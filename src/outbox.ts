import { Store, safeError } from './store.ts';
import type { Env, JobRow, PostRow } from './types.ts';
import { DiscordClient, DiscordError, MAX_ATTACHMENT_BYTES } from './discord/client.ts';
import { highestRole, isManageableTierRole, ROLE_AUDIT_INTERVAL_MS } from './discord/roles.ts';
import type { DiscordMessage, MessagePayload } from './discord/client.ts';
import { renderPost, textMessage } from './discord/render.ts';
import { dayKey, weekKey } from './domain/time.ts';
import { levelForXp, tierForLevel } from './domain/xp.ts';
import { planQuoteMessages, prepareQuotePart, attachmentManifest, matchesAttachmentManifest, MediaUnavailableError, type QuotePartDescriptor, type QuoteAttachmentManifest } from './discord/media.ts';
import { registerDrawParts, releaseDrawReservation, type DrawResponse } from './draw-responses.ts';
import { SHARED_IMAGE_ROOT_KINDS, claimSharedImages, sharedImageDoneStatements, releaseSharedImagesStatements } from './shared-images.ts';
import { refreshQueuedImage } from './image-draw.ts';
interface Payload {
 postId?:string;replyTo?:string;day?:string;week?:string;message?:string;userId?:string;
 reconcileBefore?:string;contentSnapshot?:string;reconcileMatch?:string;reconcileChecked?:string[];
 quotePart?:QuotePartDescriptor;quoteParts?:QuotePartDescriptor[];
 parentInteractionId?:string;parentJobId?:string;partIndex?:number;
 attachmentManifest?:QuoteAttachmentManifest[];
 targetUserId?:string;roleId?:string|null;memberSpecified?:boolean;period?:string;attachmentId?:string;
 sharedImageRoot?:string;
}
const sharedRoots=new Set<string>(SHARED_IMAGE_ROOT_KINDS);
function ownedImageRelease(job:JobRow,owner:string):[string,(string|number|null)[]][] {
 return releaseSharedImagesStatements(job.id).map(([sql,args])=>[
  `${sql} AND EXISTS(SELECT 1 FROM outbox WHERE id=? AND revision=?)
    AND EXISTS(SELECT 1 FROM locks WHERE name=? AND owner=?)`,
  [...args,job.id,job.revision,`delivery:${job.id}`,owner],
 ]);
}

/** Known metadata is only an inexpensive prefilter. The byte manifest receives
 * the authoritative all-or-nothing reservation immediately before REST. */
function blockedImagesSql(postExpression:string,attachments=false):string {
 return `SELECT 1 FROM quote_media m WHERE m.post_id=${postExpression}
  ${attachments?'AND m.attachment_id IN (SELECT value FROM json_each(?))':''}
  AND (COALESCE('sha256:'||m.content_sha256,'attachment:'||m.post_id||':'||m.attachment_id) IN (SELECT image_key FROM shared_recent_images)
   OR EXISTS(SELECT 1 FROM shared_image_claims c
    WHERE c.image_key=COALESCE('sha256:'||m.content_sha256,'attachment:'||m.post_id||':'||m.attachment_id) AND c.job_id<>?))`;
}
async function sharedPostBlocked(s:Store,job:JobRow,p:Payload):Promise<boolean> {
 const ids=job.kind==='image_draw'?[p.attachmentId!]:job.kind==='quote_part'?p.quotePart?.sourceAttachmentIds:undefined;
 const row=await s.one<{blocked:number}>(`SELECT EXISTS(${blockedImagesSql('?',ids!==undefined)}) AS blocked`,
  [p.postId!,...(ids!==undefined?[JSON.stringify(ids)]:[]),job.id]);
 return row?.blocked===1;
}
async function deferShared(s:Store,job:JobRow,p:Payload,now:number,owner:string):Promise<void> {
 // This only runs before a send or after a complete reconciliation proved it
 // absent. Continuations keep their original part; root jobs can plan afresh.
 if(!['image_draw','quote_part'].includes(job.kind)){delete p.quotePart;delete p.quoteParts;}
 delete p.attachmentManifest;delete p.contentSnapshot;delete p.reconcileBefore;delete p.reconcileMatch;delete p.reconcileChecked;
 await s.batch([
  [`UPDATE outbox SET status='pending',payload=?,next_at=?,error=NULL WHERE id=? AND revision=?
    AND EXISTS(SELECT 1 FROM locks WHERE name=? AND owner=?)`,[JSON.stringify(p),now+60_000,job.id,job.revision,`delivery:${job.id}`,owner]],
  ...ownedImageRelease(job,owner),
 ]);
}
async function replaceSharedPost(s:Store,job:JobRow,p:Payload,env:Env,now:number,owner:string):Promise<{job:JobRow;payload:Payload;post:PostRow}|null> {
 if(job.kind==='quote_part')return null;
 if(job.kind==='image_draw'){
  const refreshed=await refreshQueuedImage(s,env.DISCORD_GUILD_ID,job,now,owner);
  if(!refreshed)return null;
  const payload=JSON.parse(refreshed.payload) as Payload,post=await s.post(payload.postId!);
  return post?{job:refreshed,payload,post}:null;
 }
 const daily=job.kind==='daily';
 const replacement=await s.one<PostRow>(`SELECT p.* FROM posts p JOIN quote_sources q ON q.post_id=p.id
  WHERE p.status<>'excluded' AND q.guild_id=? AND q.media_missing=0
   AND NOT EXISTS(${blockedImagesSql('p.id')})
   ${daily?`AND EXISTS(SELECT 1 FROM featured f WHERE f.post_id=p.id AND f.active=1)
    AND NOT EXISTS(SELECT 1 FROM archaeology a WHERE a.post_id=p.id
     AND a.cycle=(SELECT cycle FROM archaeology WHERE day=?) AND a.day<>? AND a.sent_at IS NOT NULL)`:''}
  ORDER BY RANDOM() LIMIT 1`,[env.DISCORD_GUILD_ID,job.id,...(daily?[p.day!,p.day!]:[])]);
 if(!replacement)return null;
 const payload:Payload={postId:replacement.id,...(p.replyTo?{replyTo:p.replyTo}:{}),...(p.day?{day:p.day}:{}),sharedImageRoot:job.kind};
 const encoded=JSON.stringify(payload);
 const statements:[string,(string|number|null)[]][]=[[
  `UPDATE outbox SET status='pending',payload=?,next_at=?,error=NULL WHERE id=? AND revision=?
   AND EXISTS(SELECT 1 FROM locks WHERE name=? AND owner=?)`,[encoded,now,job.id,job.revision,`delivery:${job.id}`,owner],
 ],...ownedImageRelease(job,owner)];
 if(daily)statements.push([
  `UPDATE archaeology SET post_id=? WHERE day=? AND sent_at IS NULL
   AND EXISTS(SELECT 1 FROM outbox WHERE id=? AND revision=? AND payload=?)
   AND EXISTS(SELECT 1 FROM locks WHERE name=? AND owner=?)`,[replacement.id,p.day!,job.id,job.revision,encoded,`delivery:${job.id}`,owner],
 ]);
 const results=await s.batch(statements);
 return results[0]!.meta.changes?{job:{...job,status:'pending',payload:encoded},payload,post:replacement}:null;
}

function isSnowflake(value:unknown):value is string {
 return typeof value==='string'&&/^[1-9]\d{0,19}$/.test(value)&&BigInt(value)<=18446744073709551615n;
}
/** A queued image draw has one immutable recipient, header and source image.
 * No continuation or reply fields may turn it into another notification. */
function isImageDrawPayload(job:JobRow,value:unknown):value is Payload {
 if(!value||typeof value!=='object'||Array.isArray(value)||!isSnowflake(job.channel_id)||!job.id.startsWith('image-draw:')||job.id.length<12)return false;
 const p=value as Payload,part=p.quotePart;
 if(p.memberSpecified!==undefined&&typeof p.memberSpecified!=='boolean')return false;
 if(typeof p.postId!=='string'||!/^discord:[1-9]\d{0,19}$/.test(p.postId)||!isSnowflake(p.postId.slice(8))||
    !isSnowflake(p.targetUserId)||(p.memberSpecified===true?p.roleId!==null:!isSnowflake(p.roleId))||!isSnowflake(p.attachmentId)||
    typeof p.period!=='string'||p.period.length<1||p.period.length>80||p.period.trim()!==p.period||/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(p.period))return false;
 const header=`<@${p.targetUserId}>的${p.period}belike:`;
 if(!part||part.version!==1||part.postId!==p.postId||part.content!==header||part.legacy!==undefined||part.replyTo!==undefined||
    !Array.isArray(part.sourceAttachmentIds)||part.sourceAttachmentIds.length!==1||part.sourceAttachmentIds[0]!==p.attachmentId||
    !Array.isArray(part.attachments)||part.attachments.length!==1||p.replyTo!==undefined||p.parentInteractionId!==undefined||p.parentJobId!==undefined||p.partIndex!==undefined||
    (p.quoteParts!==undefined&&(!Array.isArray(p.quoteParts)||p.quoteParts.length!==0))||
    (p.contentSnapshot!==undefined&&p.contentSnapshot!==header))return false;
 const image=part.attachments[0];
 if(!image||image.attachmentId!==p.attachmentId||typeof image.filename!=='string'||image.filename.length===0||image.filename.length>180||
  /[/\\\u0000-\u001f\u007f]/u.test(image.filename)||typeof image.size!=='number'||!Number.isSafeInteger(image.size)||image.size<=0||image.size>MAX_ATTACHMENT_BYTES||
  !(image.contentType===null||(typeof image.contentType==='string'&&image.contentType.toLowerCase().startsWith('image/'))))return false;
 const manifest=p.attachmentManifest;
 if(manifest!==undefined&&(!Array.isArray(manifest)||manifest.length!==1||!manifest[0]||manifest[0].filename!==image.filename||
   !Number.isSafeInteger(manifest[0].size)||manifest[0].size<=0||manifest[0].size>MAX_ATTACHMENT_BYTES||typeof manifest[0].sha256!=='string'||!/^[a-f0-9]{64}$/.test(manifest[0].sha256)))return false;
 if(['sending','uncertain'].includes(job.status)&&(p.contentSnapshot!==header||manifest?.length!==1))return false;
 return true;
}

export function renderRow(post:PostRow,title:string,marker?:string,replyTo?:string):MessagePayload {
 return renderPost({id:post.id,author:post.author,text:post.text,url:post.url,publishedAt:post.published_at,imageUrl:post.image_url,selectedWeek:post.selected_week,votes:post.votes},{title,marker,replyTo});
}
export async function jobNonce(id:string):Promise<string> {
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(id));
 return [...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,24);
}
/** Immediately try this command's durable work, leaving delays and uncertainty
 * for the normal outbox. It never drains older or unrelated jobs. */
export async function deliverImageDrawNow(s:Store,d:DiscordClient,env:Env,now:number,jobId:string):Promise<void> {
 const settings=await s.settings();
 if(settings.maintenance_mode==='true'||Number(settings.discord_retry_at||0)>now)return;
 await dispatch(s,d,env,settings,now,jobId);
}
export async function dispatch(s:Store,d:DiscordClient,env:Env,settings:Record<string,string>,now:number,imageDrawJobId?:string):Promise<void> {
 // Also suppress notices queued by older deployments, including ambiguous sends.
 // Never resend an operational warning or spend Discord requests reconciling it.
 if(imageDrawJobId===undefined)await s.run("UPDATE outbox SET status='suppressed',revision=revision+1 WHERE kind='notice' AND status IN ('pending','uncertain','sending')");
 const scoped=imageDrawJobId===undefined?null:await s.one<JobRow>("SELECT * FROM outbox WHERE id=? AND kind='image_draw' AND status IN ('pending','uncertain','sending') AND next_at<=?",[imageDrawJobId,now]);
 const jobs=imageDrawJobId===undefined?await s.nextJobs(now):scoped?[scoped]:[];
 for(const candidate of jobs) {
  const leased=sharedRoots.has(candidate.kind)||candidate.kind==='quote_part';
  if(s.queries>s.maxQueries-(leased?20:16)) break;
  let job=candidate;
  const leaseName=`delivery:${job.id}`;
  const leaseOwner=leased?await s.lock(leaseName,now,180000):null;
  if(leased&&!leaseOwner)continue;
  try{
  if(leaseOwner){
   // A cron snapshot may predate immediate delivery. Re-read under the shared
   // job lease and fence stale runners using the existing revision checks.
   const fresh=await s.one<JobRow>(`UPDATE outbox SET revision=revision+1
     WHERE id=? AND kind=? AND status IN ('pending','uncertain','sending') AND next_at<=?
       AND NOT EXISTS(SELECT 1 FROM settings WHERE key='maintenance_mode' AND value='true')
       AND NOT EXISTS(SELECT 1 FROM settings WHERE key='discord_retry_at' AND CAST(value AS REAL)>?)
     RETURNING *`,[job.id,job.kind,now,now]);
   if(!fresh)continue;
   job=fresh;
  }
  let payload:Payload;
  try{payload=JSON.parse(job.payload) as Payload;}catch(error){if(job.kind==='image_draw'){await cancel(s,job);continue;}throw error;}
  const imageDraw=job.kind==='image_draw';
  let sharedRoot=sharedRoots.has(job.kind)?job.kind:job.kind==='quote_part'&&payload.sharedImageRoot&&sharedRoots.has(payload.sharedImageRoot)?payload.sharedImageRoot:null;
  let parentInvalid=false;
  if(imageDraw&&!isImageDrawPayload(job,payload)){await cancel(s,job);continue;}
  let retryIntent:DrawResponse|null=null;
  try {
   if(job.kind==='roles') {
    await syncRole(s,d,env,payload.userId!,settings.bot_id);
    // A bind or promotion may have queued a newer revision during the
    // Discord requests. Only the version actually handled may go to sleep.
    await s.run(`UPDATE outbox SET status='sent',next_at=?,attempts=0,error=NULL
      WHERE id=? AND revision=?`,[now+ROLE_AUDIT_INTERVAL_MS,job.id,job.revision]);
    continue;
   }
   // Ignore obsolete delivery jobs when running in Discord quote mode.
   if(job.kind==='manual'||(job.kind==='post'&&settings.content_mode==='discord_quotes_v1')) {await cancel(s,job);continue;}
   // Turning off ambient quotes cancels unsent work immediately. Ambiguous
   // deliveries still reconcile below so an already posted copy stays mapped.
   if(job.kind==='ambient'&&settings.ambient_enabled!=='true'&&!['sending','uncertain'].includes(job.status)) {await cancel(s,job);continue;}
   if(job.kind==='draw_retry') {
    retryIntent=await s.one<DrawResponse>('SELECT * FROM draw_responses WHERE interaction_id=?',[payload.parentInteractionId??'']);
    if(!retryIntent||retryIntent.status!=='pending'||retryIntent.post_id!==payload.postId||retryIntent.channel_id!==job.channel_id||
       (retryIntent.expected_ready&&!payload.quotePart)) {await cancel(s,job);continue;}
   }
   if(job.kind==='quote_part') {
    const parent:{status:string;kind?:string;sharedRoot?:string|null}|null=payload.parentInteractionId
     ?await s.one<{status:string}>('SELECT status FROM draw_responses WHERE interaction_id=?',[payload.parentInteractionId])
     :await s.one<{status:string;kind:string;sharedRoot:string|null}>(`SELECT status,kind,
       json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,'$.sharedImageRoot') AS sharedRoot FROM outbox WHERE id=?`,[payload.parentJobId??'']);
    if(parent?.kind)sharedRoot=sharedRoots.has(parent.kind)?parent.kind:parent.sharedRoot&&sharedRoots.has(parent.sharedRoot)?parent.sharedRoot:null;
    parentInvalid=!parent||['cancelled','failed','unresolved'].includes(parent.status);
    const reconcileFirst=sharedRoot&&['sending','uncertain'].includes(job.status);
    if(parentInvalid&&!reconcileFirst){await cancel(s,job);continue;}
    if(parent?.status!=='sent'&&!reconcileFirst){await s.run('UPDATE outbox SET next_at=? WHERE id=?',[now+60_000,job.id]);continue;}
   }
   if(sharedRoot)payload.sharedImageRoot=sharedRoot;
   let post:PostRow|null=null;
   let imagePostEligible=false;
   let invalidPost=false;
   if(payload.postId) {
    post=await s.one<PostRow>(`SELECT p.*,f.votes,f.week AS selected_week,f.active,f.retired,f.bubble_enabled,
      EXISTS(SELECT 1 FROM quote_sources q WHERE q.post_id=p.id AND q.media_missing=0) AS quote_eligible,
      (SELECT q.guild_id FROM quote_sources q WHERE q.post_id=p.id) AS quote_guild_id
      FROM posts p LEFT JOIN featured f ON f.post_id=p.id WHERE p.id=?`,[payload.postId]);
    const extras=post as (PostRow & {active?:number;retired?:number;bubble_enabled?:number;quote_eligible?:number;quote_guild_id?:string})|null;
    imagePostEligible=!!post&&post.status!=='excluded'&&extras?.quote_eligible===1&&extras.quote_guild_id===env.DISCORD_GUILD_ID;
    invalidPost=!post||post.status==='excluded'||(['ambient','mention','image_draw'].includes(job.kind)&&extras?.quote_eligible!==1)||(!['post','quote_part','draw_retry','ambient','mention','image_draw'].includes(job.kind)&&extras?.active!==1&&!(job.kind==='weekly'&&extras?.retired===1))||(job.kind==='bubble'&&extras?.bubble_enabled!==1)||(imageDraw&&!imagePostEligible);
    // Any ambiguous shared image may already be public. Record that delivery
    // before a source withdrawal, hall change or date boundary can cancel it.
    if(invalidPost&&!(sharedRoot&&['sending','uncertain'].includes(job.status))){await cancel(s,job);continue;}
   }
   const expiredDaily=job.kind==='daily'&&payload.day!==dayKey(now);
   if(expiredDaily&&!['sending','uncertain'].includes(job.status)){await cancel(s,job);continue;}
   // A delayed bubble is discarded; only reconciliation of an uncertain send survives the deadline.
   if(job.kind==='bubble'&&now-job.created_at>300000&&job.status==='pending') {await cancel(s,job);continue;}
   const nonce=await jobNonce(job.id);
   const marker=`σ${nonce.slice(0,12)}`;
   if(job.status==='sending'||job.status==='uncertain') {
    const recovered=await reconcile(s,d,job,payload,nonce,marker,settings,now);
    if(recovered===false) continue;
    if(recovered) {job.payload=JSON.stringify(payload);await done(s,job,recovered.id,now,Date.parse(recovered.timestamp));continue;}
    if(sharedRoot)await s.batch(ownedImageRelease(job,leaseOwner!));
    if(retryIntent?.expected_ready) {
     // A complete, successful history check proved the Bot send absent. Its
     // unsent media may now be refreshed without overwriting a real delivery.
     await s.batch([
      ['DELETE FROM draw_response_parts WHERE interaction_id=?',[retryIntent.interaction_id]],
      ["UPDATE outbox SET status='cancelled' WHERE kind='quote_part' AND json_extract(payload,'$.parentInteractionId')=?",[retryIntent.interaction_id]],
      ["UPDATE draw_responses SET expected_ready=0 WHERE interaction_id=? AND status='pending'",[retryIntent.interaction_id]],
     ]);
     retryIntent.expected_ready=0;
    }
    if(job.kind==='bubble'&&now-job.created_at>300000) {await cancel(s,job);continue;}
   }
   if(invalidPost||parentInvalid||expiredDaily){await cancel(s,job);continue;}
   if(job.kind==='ambient'&&settings.ambient_enabled!=='true') {await cancel(s,job);continue;}
   if(sharedRoot&&post&&await sharedPostBlocked(s,job,payload)){
    const replacement=await replaceSharedPost(s,job,payload,env,now,leaseOwner!);
    if(!replacement){await deferShared(s,job,payload,now,leaseOwner!);continue;}
    job=replacement.job;payload=replacement.payload;post=replacement.post;
    payload.sharedImageRoot=sharedRoot;
    if(imageDraw)imagePostEligible=true;
   }
   if(imageDraw){
    if(!imagePostEligible){await cancel(s,job);continue;}
    // Get Guild Member returns the current user and role IDs, not a cached list.
    // https://docs.discord.com/developers/resources/guild#get-guild-member
    let member;
    try{member=await d.getMember(env.DISCORD_GUILD_ID,payload.targetUserId!);}
    catch(error){if(error instanceof DiscordError&&error.status===404){await cancel(s,job);continue;}throw error;}
    if(member.user?.id!==payload.targetUserId||member.user?.bot||(payload.memberSpecified!==true&&(!Array.isArray(member.roles)||!member.roles.includes(payload.roleId!)))){await cancel(s,job);continue;}
   }
   let message:MessagePayload;
   if(post) {
    if(!payload.quotePart) {
     const parts=await planQuoteMessages(s,d,post,payload.replyTo);
     // Skip permanently unavailable image batches while preserving later ones.
     let prepared:MessagePayload|undefined;
     for(let index=0;index<parts.length;index++) {
      try {
       prepared=await prepareQuotePart(s,d,post,parts[index]!);
       payload.quotePart=parts[index];payload.quoteParts=parts.slice(index+1);break;
      } catch(error) {if(!(error instanceof MediaUnavailableError)) throw error;}
     }
     if(!prepared) throw new MediaUnavailableError();
     message=prepared;
    } else message=await prepareQuotePart(s,d,post,payload.quotePart);
   } else {
    message=textMessage(payload.message||'我在。');
    if(payload.replyTo) message.message_reference={message_id:payload.replyTo,fail_if_not_exists:false};
   }
   if(imageDraw){
    // prepareQuotePart can preserve text when an attachment vanishes. For this
    // command the image is mandatory, so never send the notification by itself.
    if(message.files?.length!==1||message.content!==`<@${payload.targetUserId}>的${payload.period}belike:`)throw new MediaUnavailableError();
    message.notifyUserId=payload.targetUserId;
   }
   message.nonce=nonce;message.enforce_nonce=true;
   // Commit the send intent before REST. On a process crash, the next run reconciles first.
   payload.contentSnapshot=message.content ?? '';
   payload.attachmentManifest=await attachmentManifest(message);
   if(sharedRoot&&payload.attachmentManifest.length){
    // Identical files in one message are also one image, even when attached
    // twice under different filenames. Preserve the first original upload.
    const seen=new Set<string>(),keep=payload.attachmentManifest.map(file=>{
     if(seen.has(file.sha256))return false;seen.add(file.sha256);return true;
    });
    if(keep.some(value=>!value)){
     message.files=message.files!.filter((_,index)=>keep[index]);
     payload.attachmentManifest=payload.attachmentManifest.filter((_,index)=>keep[index]);
     const filenames=new Set(message.files.map(file=>file.filename));
     if(payload.quotePart){
      payload.quotePart.attachments=payload.quotePart.attachments.filter(file=>filenames.has(file.filename));
      payload.quotePart.sourceAttachmentIds=payload.quotePart.attachments.map(file=>file.attachmentId);
     }
    }
    if(!await claimSharedImages(s,job.id,payload.attachmentManifest,now)){
     await deferShared(s,job,payload,now,leaseOwner!);continue;
    }
   }
   if(retryIntent) {
    payload.partIndex=0;
    // Persist the plan before expected_ready. A crash between these writes
    // must still leave enough information to retry the same unsent part.
    const planned=await s.run('UPDATE outbox SET payload=? WHERE id=? AND revision=? AND status IN (\'pending\',\'sending\',\'uncertain\')',[JSON.stringify(payload),job.id,job.revision]);
    if(!planned.meta.changes) continue;
    message.quoteParts=[payload.quotePart!,...(payload.quoteParts??[])];
    await registerDrawParts(s,retryIntent,message);
   }
   delete payload.reconcileMatch;
   const intent=await s.run(`UPDATE outbox SET status='sending',attempted_at=?,next_at=?,attempts=attempts+1,payload=? WHERE id=? AND revision=? AND status IN ('pending','sending','uncertain')${leaseOwner?' AND EXISTS(SELECT 1 FROM locks WHERE name=? AND owner=?)':''}`,[now,now+120000,JSON.stringify(payload),job.id,job.revision,...(leaseOwner?[leaseName,leaseOwner]:[])]);
   if(!intent.meta.changes)continue;
   if(payload.parentInteractionId&&payload.partIndex!==undefined) await s.run('UPDATE draw_response_parts SET manifest=?,content=? WHERE interaction_id=? AND part_index=?',[JSON.stringify(payload.attachmentManifest),payload.contentSnapshot,payload.parentInteractionId,payload.partIndex]);
   // Keep the updated descriptor in the same object consumed by done().
   job.payload=JSON.stringify(payload);
   const sent=await d.sendMessage(job.channel_id!,message);
   await done(s,job,sent.id,now,Date.parse(sent.timestamp));
  } catch(error) {
   if(error instanceof MediaUnavailableError) {
    if(retryIntent&&!await releaseDrawReservation(s,retryIntent.interaction_id,retryIntent.post_id,now)) {
     await s.batch([
      ["UPDATE draw_responses SET status='unresolved' WHERE interaction_id=? AND status='pending'",[retryIntent.interaction_id]],
      ["UPDATE outbox SET status='cancelled' WHERE kind='quote_part' AND json_extract(payload,'$.parentInteractionId')=?",[retryIntent.interaction_id]],
     ]);
    }
    await cancel(s,job);continue;
   }
   const definitive=error instanceof DiscordError && error.status>=400 && error.status<500;
   const delay=error instanceof DiscordError&&error.retryAfterMs?Math.max(1000,error.retryAfterMs):Math.min(3600000,60_000*2**Math.min(job.attempts,6));
   // Role operations are idempotent; only ambiguous message sends require history reconciliation.
   const persisted=await s.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[job.id]);
   const reconciling=job.status==='sending'||job.status==='uncertain';
   const uncertain=(reconciling||persisted?.status==='uncertain'||(persisted?.status==='sending'&&!definitive))&&job.kind!=='roles';
   if(sharedRoot&&!uncertain)await s.batch(ownedImageRelease(job,leaseOwner!));
   await s.run(`UPDATE outbox SET status=?,next_at=?,error=?,
     attempts=attempts+CASE WHEN kind='roles' THEN 1 ELSE 0 END WHERE id=? AND revision=?`,[uncertain?'uncertain':'pending',now+delay,safeError(error),job.id,job.revision]);
   if(error instanceof DiscordError&&error.status===429) {
    if(!error.isGlobalRateLimit) continue;
    if(!error.rateLimitRecorded) await s.deferDiscord(now+error.retryAfterMs);
    break;
   }
   const label:Record<string,string>={roles:'更新段位',manual:'補入貼文',post:'轉貼新文',weekly:'公告精選',daily:'每日考古',bubble:'關鍵字冒泡',mention:'回覆標記'};
   if(job.kind!=='notice') await s.alert(`delivery-${job.kind}`,`${label[job.kind]||'發送通知'}還沒完成，晚點再試。\n${safeError(error)}`,settings,now);
  }
  }finally{if(leaseOwner)await s.unlock(leaseName,leaseOwner);}
 }
}
async function cancel(s:Store,job:JobRow) {
 await s.run(`UPDATE outbox SET status='cancelled' WHERE id=? AND revision=?`,[job.id,job.revision]);
 if(job.kind==='bubble') await s.run('DELETE FROM bubble_history WHERE message_id=? AND sent_at IS NULL',[JSON.parse(job.payload).replyTo]);
}
async function done(s:Store,job:JobRow,messageId:string|null,now:number,deliveredAt=now) {
 if(!Number.isFinite(deliveredAt)) deliveredAt=now;
 const p=JSON.parse(job.payload) as Payload;
 const statements:[string,(string|number|null)[]][]=[['UPDATE outbox SET status=\'sent\',message_id=?,error=NULL WHERE id=? AND revision=?',[messageId,job.id,job.revision]]];
 if(p.postId&&messageId&&job.channel_id) statements.push([
  `INSERT OR IGNORE INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES (?,?,?,?,?)`,
  [messageId,p.postId,job.channel_id,p.parentInteractionId?'draw':job.kind,deliveredAt],
 ]);
 if(messageId&&(sharedRoots.has(job.kind)||(job.kind==='quote_part'&&p.sharedImageRoot&&sharedRoots.has(p.sharedImageRoot)))){
  statements.push(...sharedImageDoneStatements(job.id,messageId,p.attachmentManifest??[],deliveredAt));
 }
 if(p.parentInteractionId&&p.partIndex!==undefined&&messageId) statements.push([
  "UPDATE draw_response_parts SET message_id=?,status='sent' WHERE interaction_id=? AND part_index=?",
  [messageId,p.parentInteractionId,p.partIndex],
 ]);
 if(job.kind==='draw_retry'&&p.parentInteractionId&&messageId) statements.push([
  "UPDATE draw_responses SET message_id=?,status='sent',scan_before=NULL WHERE interaction_id=? AND status='pending'",
  [messageId,p.parentInteractionId],
 ]);
 if(p.quoteParts?.length&&messageId&&!['draw_retry','image_draw'].includes(job.kind)) statements.push([
  `INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
    SELECT ?||':'||j.key,'quote_part',?,json_object('postId',?,'quotePart',json(j.value),'parentJobId',?,'partIndex',CAST(j.key AS INTEGER)+1,'sharedImageRoot',?),?,?
    FROM json_each(?) j`,
  [`quote-part:${job.id}`,job.channel_id,p.postId!,job.id,sharedRoots.has(job.kind)?job.kind:p.sharedImageRoot??null,now,now,JSON.stringify(p.quoteParts)],
 ]);
 // Register the actual copy timestamp first. posts.delivered_at may already be
 // the older first draw, and the legacy-message trigger must not reuse it here.
 if(job.kind==='post'&&messageId) statements.push([`UPDATE posts SET status='posted',message_id=?,channel_id=?,delivered_at=COALESCE(delivered_at,?),week=COALESCE(week,?) WHERE id=? AND status='pending'`,[messageId,job.channel_id,deliveredAt,weekKey(deliveredAt),p.postId!]]);
 if(job.kind==='bubble') statements.push(['UPDATE bubble_history SET sent_at=? WHERE message_id=?',[now,p.replyTo!]]);
 if(job.kind==='daily') statements.push(['UPDATE archaeology SET sent_at=? WHERE day=?',[now,p.day!]]);
 await s.batch(statements);
}
async function reconcile(s:Store,d:DiscordClient,job:JobRow,p:Payload,nonce:string,marker:string,settings:Record<string,string>,now:number):Promise<DiscordMessage|null|false> {
 let botId=settings.bot_id;
 if(!botId) {botId=(await d.getMe()).id;await s.set('bot_id',botId);settings.bot_id=botId;}
 const messages=await d.getMessages(job.channel_id!,{limit:100,...(p.reconcileBefore?{before:p.reconcileBefore}:{})});
 const hasImages=!!p.attachmentManifest?.length;
 const existing=messages.find(m=>m.author.id===botId&&(String(m.nonce)===nonce||m.embeds?.some(e=>e.footer?.text?.includes(marker))));
 if(existing&&!hasImages&&(!p.attachmentManifest||await matchesAttachmentManifest(d,existing,p.attachmentManifest))) return existing;
 // REST history omits nonce. New plain messages have no visible tracking footer,
 // so reconcile against the persisted send snapshot, time, author and reply target.
 // Command replies and already-accounted deliveries can never satisfy another job.
 let matched:DiscordMessage|undefined;
 if(p.contentSnapshot!==undefined||(hasImages&&existing)) {
  const start=(job.attempted_at??job.created_at)-1000;
  const candidates=messages.filter(m=>m.author.id===botId&&!m.interaction_metadata&&!m.interaction&&!m.edited_timestamp&&
   m.content===p.contentSnapshot&&(m.message_reference?.message_id??undefined)===p.replyTo&&
   Date.parse(m.timestamp)>=start&&Date.parse(m.timestamp)<=start+121000);
  if(hasImages&&existing&&!candidates.some(candidate=>candidate.id===existing.id)&&
    (p.contentSnapshot===undefined||existing.content===p.contentSnapshot)) candidates.unshift(existing);
  if(candidates.length) {
   const recorded=await s.all<{message_id:string}>('SELECT message_id FROM outbox WHERE message_id IN (SELECT value FROM json_each(?)) AND id<>? UNION SELECT message_id FROM post_messages WHERE message_id IN (SELECT value FROM json_each(?))',[JSON.stringify(candidates.map(m=>m.id)),job.id,JSON.stringify(candidates.map(m=>m.id))]);
   const used=new Set(recorded.map(row=>row.message_id));
   const available=candidates.filter(candidate=>!used.has(candidate.id));
   if(hasImages) {
    // One image candidate can already require ten CDN requests. Persist each
    // completed candidate so later invocations never restart the same page's
    // expensive hashes or resend before the entire page has been checked.
    const checked=new Set(p.reconcileChecked??[]);
    const candidate=available.find(message=>!checked.has(message.id));
    if(candidate) {
     if(await matchesAttachmentManifest(d,candidate,p.attachmentManifest!)) {
      // Leave this second positive unchecked. Retrying remains explicitly
      // ambiguous instead of forgetting it and accepting only the first match.
      if(p.reconcileMatch&&p.reconcileMatch!==candidate.id) throw new DiscordError('找到多則相同訊息，先停止重送。請管理員核對。',503,3600000);
      p.reconcileMatch=candidate.id;
     }
     checked.add(candidate.id);
    }
    p.reconcileChecked=[...checked];
    if(available.some(message=>!checked.has(message.id))) {
     await s.run("UPDATE outbox SET status='uncertain',payload=?,next_at=? WHERE id=?",[JSON.stringify(p),now+60000,job.id]);
     return false;
    }
    matched=available.find(message=>message.id===p.reconcileMatch);
   } else {
    const matches:DiscordMessage[]=[];
    for(const candidate of available) {
     if(p.attachmentManifest?await matchesAttachmentManifest(d,candidate,p.attachmentManifest):(candidate.attachments??[]).length===0&&!!p.contentSnapshot) matches.push(candidate);
    }
    const ids=new Set([...(p.reconcileMatch?[p.reconcileMatch]:[]),...matches.map(message=>message.id)]);
    if(ids.size>1) throw new DiscordError('找到多則相同訊息，先停止重送。請管理員核對。',503,3600000);
    p.reconcileMatch=[...ids][0];
    matched=matches.find(message=>message.id===p.reconcileMatch);
   }
  }
 }
 const oldest=messages[messages.length-1];
 if(messages.length===100 && Date.parse(oldest.timestamp)>(job.attempted_at||job.created_at)-60_000) {
  if(oldest.id===p.reconcileBefore) throw new DiscordError('Discord history pagination made no progress',503,60000);
  p.reconcileBefore=oldest.id;
  delete p.reconcileChecked;
  await s.run(`UPDATE outbox SET status='uncertain',payload=?,next_at=? WHERE id=?`,[JSON.stringify(p),now+60000,job.id]);
  return false;
 }
 delete p.reconcileBefore;
 delete p.reconcileChecked;
 await s.run('UPDATE outbox SET payload=? WHERE id=?',[JSON.stringify(p),job.id]);
 if(p.reconcileMatch) return matched??await d.getMessage(job.channel_id!,p.reconcileMatch);
 return null;
}
export async function syncRole(s:Store,d:DiscordClient,env:Env,userId:string,knownBotId?:string) {
 const member=await s.one<{xp:number}>('SELECT xp FROM members WHERE user_id=?',[userId]);
 if(!member) return;
 const mappings=await s.all<{tier:number;role_id:string}>('SELECT * FROM tier_roles');
 if(!mappings.length) throw new Error('還沒建段位身分組，用 /sig 設定 建立就好');
 const desired=mappings.find(r=>r.tier===tierForLevel(levelForXp(member.xp)).index);
 if(!desired) throw new Error('這個段位還沒綁身分組，用 /sig 設定 綁定');
 let current;
 try {current=await d.getMember(env.DISCORD_GUILD_ID,userId);}
 catch(error) {
  // Discord's Unknown Member on this specific lookup means they left. The
  // weekly verification will find them again if they rejoin.
  if(error instanceof DiscordError && error.status===404 && error.code===10007)return;
  throw error;
 }
 const botId=knownBotId||(await d.getMe()).id;
 const [roles,self]=await Promise.all([d.getRoles(env.DISCORD_GUILD_ID),d.getMember(env.DISCORD_GUILD_ID,botId)]);
 const selfRoles=roles.filter(r=>r.id===env.DISCORD_GUILD_ID||self.roles.includes(r.id));
 const permissions=selfRoles.reduce((p,r)=>p|BigInt(r.permissions),0n);
 if(!(permissions&(1n<<28n))&&!(permissions&8n)) throw new Error('我沒有「管理身分組」權限，麻煩管理員開一下');
 const highest=highestRole(selfRoles,env.DISCORD_GUILD_ID);
 const role=roles.find(r=>r.id===desired.role_id);
 if(!isManageableTierRole(role,highest,env.DISCORD_GUILD_ID)) throw new Error('段位角色不存在、含額外權限或高於機器人，麻煩管理員調整');
 if(!current.roles.includes(desired.role_id)) await d.addRole(env.DISCORD_GUILD_ID,userId,desired.role_id);
 const retired=await s.one<{value:string}>("SELECT value FROM settings WHERE key='retired_tier_roles'");
 const managed=new Set([...mappings.map(r=>r.role_id),...(retired?JSON.parse(retired.value) as string[]:[])]);
 for(const old of managed) if(old!==desired.role_id&&current.roles.includes(old)) await d.removeRole(env.DISCORD_GUILD_ID,userId,old);
}
