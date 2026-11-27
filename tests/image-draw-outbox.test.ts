import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DiscordClient, type DiscordMember, type DiscordMessage } from '../src/discord/client.ts';
import type { QuotePartDescriptor } from '../src/discord/media.ts';
import { deliverImageDrawNow, dispatch } from '../src/outbox.ts';
import { Store } from '../src/store.ts';
import { dayKey, weekKey } from '../src/domain/time.ts';
import { createVoteRuns, finishVoteRun, scanVotes } from '../src/voting.ts';
import { queueImageDraw } from '../src/image-draw.ts';
import type { Env } from '../src/types.ts';
import { createTestStore } from './helpers/d1.ts';

const NOW=Date.parse('2026-10-23T04:00:00Z');
const ID='image-draw:test-1';
const HEADER='<@55>的今天belike:';
const bytes=new Uint8Array([1,2,3]);
const signed=(id:string)=>`https://cdn.discordapp.com/attachments/11/${id}/image.png?ex=fresh&hm=private`;
const message=(id:string,content='',extra:Partial<DiscordMessage>={}):DiscordMessage=>({id,channel_id:'11',author:{id:'99',bot:true},content,timestamp:new Date(NOW).toISOString(),edited_timestamp:null,...extra});
function descriptor():QuotePartDescriptor{return{version:1,postId:'discord:22',content:HEADER,sourceAttachmentIds:['44'],attachments:[{attachmentId:'44',filename:'image.png',contentType:'image/png',size:3}]};}
function payload(){return{postId:'discord:22',targetUserId:'55',roleId:'66',period:'今天',attachmentId:'44',quotePart:descriptor()};}

async function setup(t:TestContext,hall=false){
 const store=createTestStore();t.after(()=>store.db.close());
 await store.set('bot_id','99');
 await store.run('INSERT INTO posts(id,author,text,url,kind,first_seen,status,channel_id,message_id,delivered_at,week) VALUES (?,?,?,?,?,?,?,?,?,?,?)',['discord:22','33','原句不應出現在抽圖標題','https://discord.com/channels/10/11/22','quote',NOW,'posted','11','22',NOW,weekKey(NOW)]);
 await store.run('INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete) VALUES (?,?,?,?,?,?,?,?,?,?)',['discord:22','10','11','22','33','source author',NOW-86400000,NOW,1,1]);
 for(const id of ['44','45'])await store.run('INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,?,?,?,?,?)',['discord:22',id,`image${id==='44'?'':'-2'}.png`,'image/png',3,id==='44'?0:1]);
 if(hall)await store.run('INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,?,?,?)',['discord:22',weekKey(NOW),9,NOW]);
 const env:Env={DB:store.db,TASKS:{async run(){}},DISCORD_BOT_TOKEN:'token',DISCORD_APPLICATION_ID:'99',DISCORD_PUBLIC_KEY:'',DISCORD_GUILD_ID:'10'};
 await store.enqueue(ID,'image_draw','11',payload(),NOW);
 const state={member:{user:{id:'55'},roles:['66']} as DiscordMember,memberStatus:200,sourceStatus:200,sourceImages:true,sourceAttachmentIds:['44','45'],deliveryTime:NOW,cdnStatus:200,distinctImages:false,failSends:0,omitNonce:false,memberCalls:0,sourceCalls:0,historyCalls:0,beforeMember:undefined as (()=>Promise<void>)|undefined,downloads:[] as string[],sends:[] as Array<{body:Record<string,unknown>;files:Uint8Array[]}>,history:[] as DiscordMessage[]};
 const fetcher=(async(url:string|URL|Request,init?:RequestInit)=>{
  const parsed=new URL(String(url));
  if(parsed.hostname==='cdn.discordapp.com'){
   state.downloads.push(parsed.href);
   const data=state.distinctImages?new Uint8Array([1,2,Number(parsed.pathname.split('/')[3])%256]):bytes;
   return state.cdnStatus===200?new Response(data,{headers:{'Content-Type':'image/png'}}):new Response('',{status:state.cdnStatus});
  }
  if(parsed.pathname.endsWith('/guilds/10/members/55')){
   state.memberCalls++;
   await state.beforeMember?.();
   return state.memberStatus===200?Response.json(state.member):Response.json({code:10007},{status:state.memberStatus});
  }
  if(parsed.pathname.endsWith('/channels/11/messages/22')){
   state.sourceCalls++;
   return state.sourceStatus===200?Response.json(message('22','原句',{author:{id:'33'},attachments:state.sourceImages?state.sourceAttachmentIds.map(id=>({id,filename:`image${id==='44'?'':'-2'}.png`,content_type:'image/png',size:3,url:signed(id)})):[]})):Response.json({code:10008},{status:state.sourceStatus});
  }
  if(parsed.pathname.endsWith('/channels/11/messages')&&init?.method==='GET'){
   state.historyCalls++;return Response.json(state.history);
  }
  if(parsed.pathname.endsWith('/channels/11/messages')&&init?.method==='POST'){
   const form=init.body instanceof FormData?init.body:undefined;
   const body=JSON.parse(String(form?form.get('payload_json'):init.body)) as Record<string,unknown>;
   const files:Uint8Array[]=[];
   if(form)for(const [name,value]of form.entries())if(name.startsWith('files[')&&value instanceof File)files.push(new Uint8Array(await value.arrayBuffer()));
   state.sends.push({body,files});
   const sent=message(String(100+state.sends.length),String(body.content??''),{timestamp:new Date(state.deliveryTime).toISOString(),...(!state.omitNonce?{nonce:body.nonce as string}:{}),attachments:files.map((file,index)=>({id:String(144+index),filename:'image.png',size:file.byteLength,url:signed(String(144+index))}))});
   state.history=[sent,...state.history];
   if(state.failSends-->0)return new Response('',{status:503});
   return Response.json(sent);
  }
  throw new Error(`Unexpected test request: ${init?.method} ${parsed.pathname}`);
 }) as typeof fetch;
 const makeClient=()=>new DiscordClient('token',{maxRequests:14,fetcher});
 const client=makeClient();
 async function run(at=NOW){const bounded=new Store(store.db,32);await dispatch(bounded,client,env,{bot_id:'99'},at);assert.ok(bounded.queries<=32);assert.ok(client.requestsUsed<=14);return bounded;}
 return{store,env,state,client,run,makeClient};
}

test('image draw dispatches exactly one non-hall image with its exact header, one notified member and a vote mapping',async t=>{
 const{store,state,run}=await setup(t);await run();
 assert.equal(state.sends.length,1);
 assert.equal(state.sends[0]!.body.content,HEADER);
 assert.deepEqual(state.sends[0]!.files.map(file=>Array.from(file)),[[1,2,3]]);
 assert.deepEqual(state.sends[0]!.body.allowed_mentions,{parse:[],users:['55'],replied_user:false});
 assert.equal(state.memberCalls,1);assert.equal(state.downloads.length,1);assert.equal(state.downloads[0],signed('44'));
 assert.deepEqual(await store.one('SELECT post_id,kind FROM post_messages WHERE message_id=?',['101']),{post_id:'discord:22',kind:'image_draw'});
 assert.equal(await store.one('SELECT * FROM draw_history'),null);
 assert.equal(await store.one("SELECT * FROM outbox WHERE kind='quote_part'"),null);
 const voters={'22':[{id:'7'},{id:'8'}],'101':[{id:'7'},{id:'99',bot:true}]} as Record<string,Array<{id:string;bot?:boolean}>>;
 const voter={async getMessage(_channel:string,id:string){return message(id,'',{reactions:[{emoji:{id:null,name:'⭐'},count:voters[id]!.length}]});},async getReactionUsers(_channel:string,id:string){return voters[id]!;}} as unknown as DiscordClient;
 await createVoteRuns(store,NOW+60000);
 for(let index=0;index<5;index++){await scanVotes(store,voter,NOW+60000+index);await finishVoteRun(store,NOW+60000+index);if(!await store.one("SELECT id FROM vote_runs WHERE status='pending'"))break;}
 assert.deepEqual(await store.one('SELECT post_id,votes FROM scores'),{post_id:'discord:22',votes:3});
});

test('a vanished image cancels silently instead of posting a bare member notification',async t=>{
 const{store,state,run}=await setup(t,true);state.sourceImages=false;await run();
 assert.equal(state.sends.length,0);
 assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
});

test('image draw rejects malformed IDs, headers, periods, descriptors and continuation work before any Discord request',async t=>{
 const base=payload(),part=descriptor();
 const invalid:unknown[]=[null,[],{...base,postId:'discord:0'},{...base,postId:'discord:23'},{...base,targetUserId:'@everyone'},{...base,targetUserId:'18446744073709551616'},{...base,roleId:'0'},{...base,attachmentId:'45'},{...base,period:''},{...base,period:'a\nb'},{...base,period:'\u2028'},{...base,period:'今天 '},{...base,period:'a'.repeat(81)},{...base,replyTo:'777'},{...base,parentInteractionId:'777'},{...base,parentJobId:'other'},{...base,partIndex:0},{...base,quoteParts:[part]},{...base,quotePart:null},{...base,quotePart:{...part,version:2}},{...base,quotePart:{...part,postId:'discord:23'}},{...base,quotePart:{...part,legacy:true}},{...base,quotePart:{...part,replyTo:'777'}},{...base,quotePart:{...part,content:'<@55>的今天belike: @everyone'}},{...base,quotePart:{...part,sourceAttachmentIds:['45']}},{...base,quotePart:{...part,attachments:[]}},{...base,quotePart:{...part,attachments:[part.attachments[0],part.attachments[0]]}},{...base,quotePart:{...part,attachments:[{...part.attachments[0],attachmentId:'45'}]}},{...base,quotePart:{...part,attachments:[{...part.attachments[0],contentType:'video/mp4'}]}},{...base,quotePart:{...part,attachments:[{...part.attachments[0],size:0}]}},{...base,quotePart:{...part,attachments:[{...part.attachments[0],filename:'../image.png'}]}}];
 for(const bad of invalid){
  const{store,state,run}=await setup(t,true);await store.run('UPDATE outbox SET payload=? WHERE id=?',[JSON.stringify(bad),ID]);await run();
  assert.deepEqual([state.memberCalls,state.sourceCalls,state.historyCalls,state.sends.length],[0,0,0,0]);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
 }
 const{store,state,run}=await setup(t);await store.run('UPDATE outbox SET payload=? WHERE id=?',['{broken',ID]);await run();
 assert.equal(state.sends.length,0);assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
});

test('image draws reject withdrawn, missing, unavailable or foreign-guild source quotes without Discord requests',async t=>{
 for(const reason of ['withdrawn','media-missing','no-source','foreign-guild']){
  const{store,state,run}=await setup(t,true);
  if(reason==='withdrawn')await store.run("UPDATE posts SET status='excluded' WHERE id='discord:22'");
  if(reason==='media-missing')await store.run('UPDATE quote_sources SET media_missing=1');
  if(reason==='no-source')await store.run('DELETE FROM quote_sources');
  if(reason==='foreign-guild')await store.run("UPDATE quote_sources SET guild_id='999'");
  await run();assert.deepEqual([state.memberCalls,state.sourceCalls,state.historyCalls,state.sends.length],[0,0,0,0]);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
 }
});

test('uncertain image jobs without a valid one-image receipt cannot claim a bare header as a delivered draw',async t=>{
 for(const manifest of [undefined,[],[{filename:'image.png',size:3,sha256:'wrong'}]]){
  const{store,state,run}=await setup(t);const saved={...payload(),contentSnapshot:HEADER,...(manifest===undefined?{}:{attachmentManifest:manifest})};
  await store.run("UPDATE outbox SET status='uncertain',payload=? WHERE id=?",[JSON.stringify(saved),ID]);
  state.history=[message('101',HEADER)];await run();
  assert.deepEqual([state.historyCalls,state.memberCalls,state.sends.length],[0,0,0]);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
  assert.equal(await store.one("SELECT * FROM post_messages WHERE kind='image_draw'"),null);
 }
});

test('members who left, lost the potato role, are bots or cannot be identified never receive an image draw',async t=>{
 for(const reason of ['left','lost-role','bot','missing-user','wrong-user']){
  const{store,state,run}=await setup(t);
  if(reason==='left')state.memberStatus=404;
  if(reason==='lost-role')state.member.roles=[];
  if(reason==='bot')state.member.user!.bot=true;
  if(reason==='missing-user')delete state.member.user;
  if(reason==='wrong-user')state.member.user!.id='999';
  await run();assert.equal(state.memberCalls,1);assert.equal(state.sourceCalls,0);assert.equal(state.sends.length,0);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
 }
});

test('specified human members can receive images without ever having the potato role or after losing it',async t=>{
 for(const roles of [['77'],[]]){
  const{store,state,run}=await setup(t);state.member.roles=roles;
  await store.run('UPDATE outbox SET payload=? WHERE id=?',[JSON.stringify({...payload(),memberSpecified:true,roleId:null}),ID]);
  await run();assert.equal(state.memberCalls,1);assert.equal(state.sends.length,1);
  assert.equal(state.sends[0]!.body.content,HEADER);
  assert.deepEqual(state.sends[0]!.body.allowed_mentions,{parse:[],users:['55'],replied_user:false});
  assert.deepEqual(await store.one('SELECT status,message_id FROM outbox WHERE id=?',[ID]),{status:'sent',message_id:'101'});
 }
});

test('specified members who left or are bots are still cancelled before reading or notifying an image',async t=>{
 for(const reason of ['left','bot']){
  const{store,state,run}=await setup(t);state.member.roles=[];
  await store.run('UPDATE outbox SET payload=? WHERE id=?',[JSON.stringify({...payload(),memberSpecified:true,roleId:null}),ID]);
  if(reason==='left')state.memberStatus=404;
  if(reason==='bot')state.member.user!.bot=true;
  await run();assert.equal(state.memberCalls,1);assert.equal(state.sourceCalls,0);assert.equal(state.sends.length,0);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
 }
});

test('random member jobs with explicit false or an omitted selection flag still require the potato role',async t=>{
 for(const memberSpecified of [undefined,false]){
  const{store,state,run}=await setup(t);state.member.roles=[];
  await store.run('UPDATE outbox SET payload=? WHERE id=?',[JSON.stringify({...payload(),...(memberSpecified===undefined?{}:{memberSpecified})}),ID]);
  await run();assert.equal(state.memberCalls,1);assert.equal(state.sourceCalls,0);assert.equal(state.sends.length,0);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
 }
});

test('invalid selection flag types or inconsistent specified-role contracts are rejected before Discord requests',async t=>{
 const invalid=[...['true','false',1,0,null,[],{}].map(memberSpecified=>({...payload(),memberSpecified})),{...payload(),memberSpecified:true},{...payload(),memberSpecified:true,roleId:undefined},{...payload(),memberSpecified:false,roleId:null},{...payload(),roleId:null}];
 for(const bad of invalid){
  const{store,state,run}=await setup(t);await store.run('UPDATE outbox SET payload=? WHERE id=?',[JSON.stringify(bad),ID]);await run();
  assert.deepEqual([state.memberCalls,state.sourceCalls,state.historyCalls,state.sends.length],[0,0,0,0]);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
 }
});

test('temporary membership lookup failures retry the same saved person and image without a bare notification',async t=>{
 const{store,state,run}=await setup(t);state.memberStatus=503;await run();
 assert.equal(state.sends.length,0);assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'pending');
 state.memberStatus=200;await run(NOW+60000);
 assert.equal(state.memberCalls,2);assert.equal(state.sends.length,1);assert.equal(state.sends[0]!.body.content,HEADER);
 const saved=JSON.parse((await store.one<{payload:string}>('SELECT payload FROM outbox WHERE id=?',[ID]))!.payload);
 assert.equal(saved.targetUserId,'55');assert.equal(saved.attachmentId,'44');
});

test('deleted sources, CDN losses and deleted saved attachment references cancel without sending a header',async t=>{
 for(const reason of ['source-404','source-403','cdn-404','missing-reference']){
  const{store,state,run}=await setup(t);
  if(reason==='source-404')state.sourceStatus=404;
  if(reason==='source-403')state.sourceStatus=403;
  if(reason==='cdn-404')state.cdnStatus=404;
  if(reason==='missing-reference')await store.run("DELETE FROM quote_media WHERE attachment_id='44'");
  await run();assert.equal(state.sends.length,0);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
  assert.equal(await store.one("SELECT * FROM outbox WHERE kind='notice'"),null);
 }
});

test('uncertain image sends recover by nonce or attachment hash without notifying or checking the member twice',async t=>{
 for(const omitNonce of [false,true]){
  const{store,state,run}=await setup(t);state.failSends=1;state.omitNonce=omitNonce;await run();
  assert.equal(state.sends.length,1);assert.match(String(state.sends[0]!.body.nonce),/^[a-f0-9]{24}$/);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'uncertain');
  state.memberStatus=404;state.member.roles=[];await run(NOW+60000);await run(NOW+120000);
  assert.equal(state.sends.length,1);assert.equal(state.memberCalls,1);assert.equal(state.sourceCalls,1);assert.equal(state.historyCalls,1);
  assert.deepEqual(await store.one('SELECT status,message_id FROM outbox WHERE id=?',[ID]),{status:'sent',message_id:'101'});
  assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE kind='image_draw'"),{post_id:'discord:22',kind:'image_draw'});
  assert.equal(await store.one("SELECT * FROM outbox WHERE kind='quote_part'"),null);
 }
});

test('an already sent image is mapped after withdrawal instead of being retried or notifying again',async t=>{
 const{store,state,run}=await setup(t);state.failSends=1;await run();
 await store.run("UPDATE posts SET status='excluded'");await store.run('UPDATE quote_sources SET media_missing=1');state.memberStatus=404;
 await run(NOW+60000);
 assert.equal(state.sends.length,1);assert.equal(state.memberCalls,1);
 assert.deepEqual(await store.one('SELECT status,message_id FROM outbox WHERE id=?',[ID]),{status:'sent',message_id:'101'});
 assert.equal((await store.all("SELECT * FROM post_messages WHERE kind='image_draw'")).length,1);
});

test('after history proves an ambiguous send absent, current role membership is checked before retrying',async t=>{
 const{store,state,run}=await setup(t);state.failSends=1;await run();state.history=[];state.member.roles=[];
 await run(NOW+60000);
 assert.equal(state.historyCalls,1);assert.equal(state.memberCalls,2);assert.equal(state.sends.length,1);
 assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'cancelled');
 assert.equal(await store.one("SELECT * FROM post_messages WHERE kind='image_draw'"),null);
});

test('a proven-absent image send retries its exact single attachment and nonce without drawing another person',async t=>{
 const{store,state,run}=await setup(t);state.failSends=1;await run();state.history=[];await run(NOW+60000);
 assert.equal(state.sends.length,2);assert.equal(state.memberCalls,2);
 assert.equal(state.sends[0]!.body.nonce,state.sends[1]!.body.nonce);
 assert.equal(state.sends[1]!.body.content,HEADER);assert.equal(state.sends[1]!.files.length,1);
 assert.deepEqual(state.sends[1]!.body.allowed_mentions,{parse:[],users:['55'],replied_user:false});
 assert.deepEqual(await store.one('SELECT status,message_id FROM outbox WHERE id=?',[ID]),{status:'sent',message_id:'102'});
 assert.equal((await store.all("SELECT * FROM post_messages WHERE kind='image_draw'")).length,1);
 assert.equal(await store.one('SELECT * FROM draw_history'),null);
});

test('an uncertain specified-member draw recovers its delivered image without rechecking the departed member',async t=>{
 const{store,state,run}=await setup(t);state.member.roles=[];state.failSends=1;state.omitNonce=true;
 await store.run('UPDATE outbox SET payload=? WHERE id=?',[JSON.stringify({...payload(),memberSpecified:true,roleId:null}),ID]);
 await run();assert.equal(state.sends.length,1);state.memberStatus=404;await run(NOW+60000);
 assert.equal(state.memberCalls,1);assert.equal(state.sends.length,1);
 assert.deepEqual(await store.one('SELECT status,message_id FROM outbox WHERE id=?',[ID]),{status:'sent',message_id:'101'});
 assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE kind='image_draw'"),{post_id:'discord:22',kind:'image_draw'});
});

test('a proven-absent specified-member send rechecks guild membership but ignores subsequent role removal',async t=>{
 for(const left of [false,true]){
  const{store,state,run}=await setup(t);state.failSends=1;
  await store.run('UPDATE outbox SET payload=? WHERE id=?',[JSON.stringify({...payload(),memberSpecified:true,roleId:null}),ID]);
  await run();state.history=[];state.member.roles=[];if(left)state.memberStatus=404;
  await run(NOW+60000);assert.equal(state.memberCalls,2);assert.equal(state.sends.length,left?1:2);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,left?'cancelled':'sent');
 }
});

test('daily, weekly and keyword jobs retain their hall restrictions and silent mention policy',async t=>{
 for(const kind of ['daily','weekly','bubble'])for(const hall of [false,true]){
  const{store,state,run}=await setup(t,hall);await store.run("UPDATE outbox SET status='cancelled'");
  await store.enqueue(`legacy:${kind}`,kind,'11',{postId:'discord:22',day:dayKey(NOW),week:weekKey(NOW),...(kind==='bubble'?{replyTo:'777'}:{})},NOW);
  await run();assert.equal(state.memberCalls,0);
  assert.equal(state.sends.length,hall?1:0);
  assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[`legacy:${kind}`]))!.status,hall?'sent':'cancelled');
  if(hall)assert.deepEqual(state.sends[0]!.body.allowed_mentions,{parse:[],replied_user:false});
 }
});

test('queued image draws resume across bounded invocations without exceeding database or request limits',async t=>{
 const{store,state,client,run}=await setup(t);await store.enqueue('image-draw:test-2','image_draw','11',payload(),NOW);
 state.distinctImages=true;
 const bounded=await run();
 assert.equal(state.sends.length,1);
 const next=await run(NOW+60000);
 assert.equal(state.sends.length,2);assert.equal(state.memberCalls,2);
 assert.equal(client.requestsUsed,8);assert.ok(bounded.queries+client.requestsUsed+2<=50);assert.ok(next.queries+client.requestsUsed+2<=50);
 assert.equal((await store.all("SELECT * FROM outbox WHERE kind='image_draw' AND status='sent'")).length,2);
 assert.equal((await store.all("SELECT * FROM post_messages WHERE kind='image_draw'")).length,2);
 assert.equal(await store.one("SELECT * FROM outbox WHERE kind='quote_part'"),null);
});

test('concurrent dispatchers cannot both send one image draw while the first is waiting for Discord',async t=>{
 const{store,env,state,client}=await setup(t);
 let entered!:()=>void,release!:()=>void;
 const ready=new Promise<void>(resolve=>{entered=resolve;});
 const gate=new Promise<void>(resolve=>{release=resolve;});
 state.beforeMember=async()=>{if(state.memberCalls===1){entered();await gate;}};
 const first=dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW);
 await ready;
 try{await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW);}finally{release();}
 await first;
 assert.equal(state.sends.length,1);assert.equal(state.memberCalls,1);
 assert.equal((await store.all("SELECT * FROM post_messages WHERE kind='image_draw'")).length,1);
});

test('immediate delivery sends its own image before cron without draining older image jobs or unrelated work',async t=>{
 const{store,env,state,client}=await setup(t);
 await store.enqueue('image-draw:older','image_draw','11',payload(),NOW-60000);
 await store.enqueue('unrelated-notice','notice','11',{message:'diagnostic'},NOW-60000);
 await store.run("UPDATE outbox SET status='pending' WHERE id='unrelated-notice'");
 const bounded=new Store(store.db,32);
 // Share the HTTP handler's database allowance, including its pre-delivery work.
 for(let count=0;count<8;count++)await bounded.one('SELECT 1 AS value');
 await deliverImageDrawNow(bounded,client,env,NOW,ID);
 assert.equal(state.sends.length,1);assert.equal(client.requestsUsed,4);
 assert.deepEqual(await store.all('SELECT id,status FROM outbox ORDER BY id'),[{id:'image-draw:older',status:'pending'},{id:ID,status:'sent'},{id:'unrelated-notice',status:'pending'}]);
 assert.ok(bounded.queries<=32);assert.ok(bounded.queries+client.requestsUsed+2<=50);
 assert.equal(await store.one('SELECT * FROM locks'),null);
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW+1000,ID);
 assert.equal(state.sends.length,1);assert.equal(client.requestsUsed,4);
});

test('immediate delivery ignores a non-image job ID and respects the image retry deadline',async t=>{
 const{store,env,state,client}=await setup(t);
 await store.enqueue('mention:other','mention','11',{postId:'discord:22',replyTo:'777'},NOW);
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,'mention:other');
 await store.run('UPDATE outbox SET next_at=? WHERE id=?',[NOW+60000,ID]);
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);
 assert.equal(client.requestsUsed,0);assert.equal(state.sends.length,0);
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW+60000,ID);
 assert.equal(state.sends.length,1);
 assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='mention:other'"))!.status,'pending');
});

test('maintenance and Discord backoff suspend immediate and stale cron image snapshots without changing the queued choice',async t=>{
 for(const key of ['maintenance_mode','discord_retry_at']){
  const{store,env,state,client}=await setup(t);await store.set(key,key==='maintenance_mode'?'true':String(NOW+60000));
  const before=await store.one('SELECT payload,revision,status FROM outbox WHERE id=?',[ID]);
  await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);
  await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW);
  assert.equal(client.requestsUsed,0);assert.equal(state.sends.length,0);
  assert.deepEqual(await store.one('SELECT payload,revision,status FROM outbox WHERE id=?',[ID]),before);
  assert.equal(await store.one('SELECT * FROM locks'),null);
  await store.set(key,key==='maintenance_mode'?'false':String(NOW));
  await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);assert.equal(state.sends.length,1);
 }
});

test('a busy image lease returns quietly and the same queued image can be delivered after release',async t=>{
 const{store,env,state,client}=await setup(t);const owner=await store.lock(`delivery:${ID}`,NOW,180000);assert.ok(owner);
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);
 assert.equal(client.requestsUsed,0);assert.equal(state.sends.length,0);
 assert.deepEqual(await store.one('SELECT owner FROM locks'),{owner});
 assert.equal((await store.one<{revision:number}>('SELECT revision FROM outbox WHERE id=?',[ID]))!.revision,1);
 await store.unlock(`delivery:${ID}`,owner);
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);assert.equal(state.sends.length,1);
});

test('immediate delivery and cron share one lease while the member lookup is still running',async t=>{
 const{store,env,state,client}=await setup(t);
 let entered!:()=>void,release!:()=>void;
 const ready=new Promise<void>(resolve=>{entered=resolve;});const gate=new Promise<void>(resolve=>{release=resolve;});
 state.beforeMember=async()=>{if(state.memberCalls===1){entered();await gate;}};
 const immediate=deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);await ready;
 try{await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW);}finally{release();}
 await immediate;
 assert.equal(state.sends.length,1);assert.equal(state.memberCalls,1);
 assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'sent');
 assert.equal(await store.one('SELECT * FROM locks'),null);
});

test('cron re-reads a stale pending snapshot after immediate delivery has already completed it',async t=>{
 const{store,env,state,client}=await setup(t);
 class StaleSnapshotStore extends Store{
  override async nextJobs(now:number,kinds?:string){
   const jobs=await super.nextJobs(now,kinds);
   await deliverImageDrawNow(new Store(store.db,32),client,env,now,ID);
   return jobs;
  }
 }
 await dispatch(new StaleSnapshotStore(store.db,32),client,env,{bot_id:'99'},NOW);
 assert.equal(state.sends.length,1);assert.equal(state.memberCalls,1);
 assert.equal((await store.all("SELECT * FROM post_messages WHERE kind='image_draw'")).length,1);
 assert.equal(await store.one('SELECT * FROM locks'),null);
});

test('a replaced delivery lease fences the old runner before POST and is not removed by its cleanup',async t=>{
 const{store,env,state,client}=await setup(t);
 state.beforeMember=async()=>{await store.run('UPDATE locks SET owner=? WHERE name=?',['replacement',`delivery:${ID}`]);};
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);
 assert.equal(state.sends.length,0);assert.deepEqual(await store.one('SELECT owner FROM locks'),{owner:'replacement'});
 assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'pending');
 await store.unlock(`delivery:${ID}`,'replacement');state.beforeMember=undefined;
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);assert.equal(state.sends.length,1);
});

test('an immediate ambiguous POST stays queued and cron reconciles its image without another notification',async t=>{
 const{store,env,state,client}=await setup(t);state.failSends=1;state.omitNonce=true;
 await deliverImageDrawNow(new Store(store.db,32),client,env,NOW,ID);
 assert.equal(state.sends.length,1);assert.equal((await store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[ID]))!.status,'uncertain');
 assert.equal(await store.one('SELECT * FROM locks'),null);
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW+60000);
 assert.equal(state.sends.length,1);assert.equal(state.memberCalls,1);
 assert.deepEqual(await store.one('SELECT status,message_id FROM outbox WHERE id=?',[ID]),{status:'sent',message_id:'101'});
 assert.equal((await store.all("SELECT * FROM post_messages WHERE kind='image_draw'")).length,1);
});

test('successful immediate image deliveries feed the seven-result window without consuming ordinary draw history',async t=>{
 const{store,env,state,makeClient}=await setup(t);await store.run('DELETE FROM outbox');
 state.distinctImages=true;
 for(let id=46;id<=52;id++)await store.run("INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES ('discord:22',?,'image.png','image/png',3,?)",[String(id),id-44]);
 state.sourceAttachmentIds=Array.from({length:9},(_,index)=>String(index+44));
 for(const id of state.sourceAttachmentIds){
  const digest=await crypto.subtle.digest('SHA-256',new Uint8Array([1,2,Number(id)%256]));
  const hash=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
  await store.run('UPDATE quote_media SET content_sha256=? WHERE attachment_id=?',[hash,id]);
 }
 store.db.sqlite.function('random',()=>0);
 const chosen:string[]=[];
 for(let index=0;index<11;index++){
  const now=NOW+index*1000,id=`image-draw:window-${index}`,client=makeClient(),bounded=new Store(store.db,32);
  state.deliveryTime=now;
  await queueImageDraw(bounded,client,'10',`window-${index}`,'11','今天',now,'55');
  const before=await store.one<{payload:string}>('SELECT payload FROM outbox WHERE id=?',[id]);assert.ok(before);
  const selected=JSON.parse(before.payload).attachmentId as string;
  assert.equal(chosen.slice(-7).includes(selected),false);chosen.push(selected);
  await deliverImageDrawNow(bounded,client,env,now,id);
  const delivered=await store.one<{status:string;sent_at:number}>("SELECT o.status,pm.sent_at FROM outbox o JOIN post_messages pm ON pm.message_id=o.message_id WHERE o.id=?",[id]);
  assert.deepEqual(delivered,{status:'sent',sent_at:now});
  assert.equal(state.sends.length,index+1);assert.equal(state.sends[index]!.files.length,1);
  assert.ok(bounded.queries<=32);assert.ok(bounded.queries+client.requestsUsed+1<=50);
 }
 assert.equal(new Set(chosen.slice(0,8)).size,8);
 assert.equal(chosen[8],chosen[0]); // The eighth-oldest success is eligible before the whole pool is exhausted.
 assert.equal(await store.one('SELECT * FROM draw_history'),null);
 assert.equal((await store.all("SELECT * FROM post_messages WHERE kind='image_draw'")).length,11);
});
