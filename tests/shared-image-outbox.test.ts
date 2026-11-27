import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {createHash} from 'node:crypto';
import {DiscordClient,type DiscordMessage} from '../src/discord/client.ts';
import {dispatch,deliverImageDrawNow} from '../src/outbox.ts';
import {queueImageDraw} from '../src/image-draw.ts';
import {Store,type Bind} from '../src/store.ts';
import {dayKey,weekKey} from '../src/domain/time.ts';
import type {Env} from '../src/types.ts';
import {createTestStore} from './helpers/d1.ts';

const NOW=Date.parse('2026-11-11T12:00:00Z');
const signed=(id:string)=>`https://cdn.discordapp.com/attachments/11/${id}/image.png?ex=fresh&hm=private`;
const bytes=(value:number)=>new Uint8Array([1,2,value]);
const hash=(value:number)=>createHash('sha256').update(bytes(value)).digest('hex');
const message=(id:string,content='',extra:Partial<DiscordMessage>={}):DiscordMessage=>({
 id,channel_id:'11',author:{id:'99',bot:true},content,timestamp:new Date(NOW).toISOString(),edited_timestamp:null,...extra,
});
type Kind='ambient'|'mention'|'daily'|'image_draw';
interface Image {id:string;value:number;known?:boolean}

async function fixture(t:TestContext){
 const store=createTestStore();t.after(()=>store.db.close());
 const env:Env={DB:store.db,TASKS:{async run(){}},DISCORD_BOT_TOKEN:'token',DISCORD_APPLICATION_ID:'99',DISCORD_PUBLIC_KEY:'',DISCORD_GUILD_ID:'10'};
 const originals=new Map<string,DiscordMessage>(),content=new Map<string,Uint8Array>();
 const state={now:NOW,failSends:0,sends:[] as Array<{body:Record<string,unknown>;files:Uint8Array[]}>,history:[] as DiscordMessage[],beforePost:undefined as (()=>Promise<void>)|undefined};
 async function quote(id:string,images:Image[],text='',hall=false){
  const postId=`discord:${id}`;
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,channel_id,message_id,delivered_at,week)
   VALUES (?,'33',?,?,'quote',?,'posted','11',?,?,?)`,[postId,text,`https://discord.com/channels/10/11/${id}`,NOW,id,NOW,weekKey(NOW)]);
  await store.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
   VALUES (?,'10','11',?,'33','原作者',?,?,1,1)`,[postId,id,NOW-86400000,NOW]);
  for(const[index,image]of images.entries()){
   content.set(image.id,bytes(image.value));
   await store.run(`INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position,content_sha256)
    VALUES (?,?,'image.png','image/png',3,?,?)`,[postId,image.id,index,image.known===false?null:hash(image.value)]);
  }
  originals.set(id,message(id,text,{author:{id:'33'},attachments:images.map(image=>({id:image.id,filename:'image.png',content_type:'image/png',size:3,url:signed(image.id)}))}));
  if(hall)await store.run('INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,?,4,?)',[postId,weekKey(NOW),NOW]);
  return postId;
 }
 const fetcher=(async(url:string|URL|Request,init?:RequestInit)=>{
  const parsed=new URL(String(url));
  if(parsed.hostname==='cdn.discordapp.com'){
   const value=content.get(parsed.pathname.split('/')[3]!);assert.ok(value,'mock image must exist');
   return new Response(new Uint8Array(value),{headers:{'Content-Type':'image/png'}});
  }
  if(parsed.pathname.endsWith('/guilds/10/members/55'))return Response.json({user:{id:'55'},roles:['66']});
  if(init?.method==='GET'&&parsed.pathname.endsWith('/channels/11/messages'))return Response.json(state.history);
  if(init?.method==='GET'){
   const original=originals.get(parsed.pathname.split('/').at(-1)!);assert.ok(original,`unexpected source ${parsed.pathname}`);return Response.json(original);
  }
  if(init?.method==='POST'&&parsed.pathname.endsWith('/channels/11/messages')){
   await state.beforePost?.();
   const form=init.body instanceof FormData?init.body:null;
   const body=JSON.parse(String(form?form.get('payload_json'):init.body)) as Record<string,unknown>;
   const files:Uint8Array[]=[],filenames:string[]=[];
   if(form)for(const[name,value]of form.entries())if(name.startsWith('files[')&&value instanceof File){files.push(new Uint8Array(await value.arrayBuffer()));filenames.push(value.name);}
   state.sends.push({body,files});
   const index=state.sends.length,id=String(1000+index);
   const attachments=files.map((file,position)=>{const attachmentId=String(50000+index*10+position);content.set(attachmentId,file);return{id:attachmentId,filename:filenames[position]!,size:file.byteLength,url:signed(attachmentId)};});
   const sent=message(id,String(body.content??''),{timestamp:new Date(state.now).toISOString(),nonce:body.nonce as string,
    ...(body.message_reference?{message_reference:body.message_reference as DiscordMessage['message_reference']}:{}),attachments});
   state.history.unshift(sent);
   if(state.failSends-->0)return new Response('',{status:503});
   return Response.json(sent);
  }
  throw Error(`Unexpected mock request ${init?.method} ${parsed.pathname}`);
 })as typeof fetch;
 const client=()=>new DiscordClient('token',{fetcher,maxRequests:14});
 async function enqueue(kind:Kind,id:string,postId:string,attachmentId?:string){
  if(kind==='image_draw'){
   assert.ok(attachmentId);
   await store.enqueue(id,kind,'11',{postId,targetUserId:'55',roleId:null,memberSpecified:true,period:'今天',attachmentId,
    quotePart:{version:1,postId,content:'<@55>的今天belike:',sourceAttachmentIds:[attachmentId],attachments:[{attachmentId,filename:'image.png',contentType:'image/png',size:3}]}},NOW);
  }else{
   if(kind==='daily')await store.run('INSERT OR IGNORE INTO archaeology(day,post_id,cycle) VALUES (?,?,1)',[dayKey(NOW),postId]);
   await store.enqueue(id,kind,'11',{postId,...(kind==='mention'?{replyTo:'777'}:{}),...(kind==='daily'?{day:dayKey(NOW)}:{})},NOW);
  }
 }
 async function run(at=NOW,scoped?:string){
  state.now=at;const bounded=new Store(store.db,32),discord=client();
  if(scoped)await deliverImageDrawNow(bounded,discord,env,at,scoped);
  else await dispatch(bounded,discord,env,{bot_id:'99',ambient_enabled:'true'},at);
  assert.ok(bounded.queries<=32);assert.ok(bounded.queries+discord.requestsUsed+2<=50,'shared history must stay inside the invocation allowance');
 }
 return{store,env,state,quote,enqueue,run,client};
}

for(const kind of ['ambient','mention','daily','image_draw']as const)test(`${kind} records each successfully displayed image in the shared history`,async t=>{
 const f=await fixture(t),images=kind==='image_draw'?[{id:'40',value:1}]:[{id:'40',value:1},{id:'41',value:2}];
 const postId=await f.quote('20',images,'原句',kind==='daily');
 await f.enqueue(kind,kind==='image_draw'?'image-draw:one':`${kind}:one`,postId,'40');await f.run();
 assert.equal(f.state.sends.length,1);
 const history=await f.store.all<{image_key:string}>('SELECT image_key FROM shared_image_deliveries ORDER BY position');
 assert.deepEqual(history.map(row=>row.image_key),images.map(image=>`sha256:${hash(image.value)}`));
 assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,0);
});

for(const kind of ['ambient','mention','daily']as const)test(`${kind} multi-image output makes all seven images unavailable to image draw`,async t=>{
 const f=await fixture(t),images=Array.from({length:7},(_,index)=>({id:String(40+index),value:index+1}));
 const postId=await f.quote('20',images,'',kind==='daily');await f.quote('21',[{id:'48',value:8}]);
 await f.enqueue(kind,`${kind}:seven`,postId);await f.run();
 assert.equal(f.state.sends[0]!.files.length,7);
 await queueImageDraw(f.store,f.client(),'10',`after-${kind}`,'11','明天',NOW+1,'55');
 const saved=JSON.parse((await f.store.one<{payload:string}>('SELECT payload FROM outbox WHERE id=?',[`image-draw:after-${kind}`]))!.payload);
 assert.equal(saved.attachmentId,'48');
 await f.run(NOW+1,`image-draw:after-${kind}`);
 assert.equal(f.state.sends.length,2);assert.deepEqual(Array.from(f.state.sends[1]!.files[0]!),Array.from(bytes(8)));
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,8);
});

test('text replies do not displace any of the seven recent images',async t=>{
 const f=await fixture(t),postId=await f.quote('20',Array.from({length:7},(_,index)=>({id:String(40+index),value:index+1})));
 const textId=await f.quote('21',[],'純文字原句');
 await f.enqueue('ambient','ambient:images',postId);await f.run();
 await f.enqueue('mention','mention:text',textId);await f.run(NOW+1);
 assert.equal(f.state.sends[1]!.files.length,0);
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,7);
 const response=await queueImageDraw(f.store,f.client(),'10','text-keeps-history','11','今天',NOW+2,'55');
 assert.notEqual(response.content,'好，等我一下。');
 assert.equal(await f.store.one("SELECT id FROM outbox WHERE id='image-draw:text-keeps-history'"),null);
});

test('automatic replies reselect a whole eligible quote instead of dropping its blocked image',async t=>{
 const f=await fixture(t),old=await f.quote('20',[{id:'40',value:1}]);
 const blocked=await f.quote('21',[{id:'41',value:1},{id:'42',value:2}],'這兩張是一組');
 const allowed=await f.quote('22',[{id:'43',value:3}],'新的完整原句');
 await f.enqueue('ambient','ambient:old',old);await f.run();
 await f.enqueue('mention','mention:reselect',blocked);
 for(let index=1;index<=3&&f.state.sends.length<2;index++)await f.run(NOW+index*60000);
 assert.equal(f.state.sends.length,2);
 assert.equal(f.state.sends[1]!.body.content,'新的完整原句');
 assert.deepEqual(f.state.sends[1]!.body.message_reference,{message_id:'777',fail_if_not_exists:false});
 assert.deepEqual(Array.from(f.state.sends[1]!.files[0]!),Array.from(bytes(3)));
 assert.equal((await f.store.one<{post_id:string}>("SELECT post_id FROM post_messages WHERE message_id='1002'"))!.post_id,allowed);
});

test('an un-fingerprinted reupload is blocked by its downloaded bytes before any public send',async t=>{
 const f=await fixture(t),old=await f.quote('20',[{id:'40',value:1}]);
 const copy=await f.quote('21',[{id:'41',value:1,known:false}]);
 await f.enqueue('ambient','ambient:old',old);await f.run();
 await f.enqueue('mention','mention:unknown-copy',copy);await f.run(NOW+1);
 assert.equal(f.state.sends.length,1);
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,1);
 assert.equal((await f.store.one<{content_sha256:string}>("SELECT content_sha256 FROM quote_media WHERE attachment_id='41'"))!.content_sha256,hash(1));
 assert.equal((await f.store.all("SELECT * FROM outbox WHERE kind='notice' AND status IN ('pending','sending','uncertain')")).length,0);
});

test('uncertain automatic images reserve their content until reconciliation records one shared delivery',async t=>{
 const f=await fixture(t),postId=await f.quote('20',[{id:'40',value:1}]);
 await f.enqueue('ambient','ambient:uncertain',postId);f.state.failSends=1;await f.run();
 assert.equal(f.state.sends.length,1);
 assert.equal((await f.store.one<{status:string}>("SELECT status FROM outbox WHERE id='ambient:uncertain'"))!.status,'uncertain');
 assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,1);
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,0);
 await queueImageDraw(f.store,f.client(),'10','while-uncertain','11','明天',NOW+1,'55');
 assert.equal(await f.store.one("SELECT id FROM outbox WHERE id='image-draw:while-uncertain'"),null);
 await f.run(NOW+60000);await f.run(NOW+120000);
 assert.equal(f.state.sends.length,1);
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,1);
 assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,0);
 assert.equal((await f.store.one<{status:string}>("SELECT status FROM outbox WHERE id='ambient:uncertain'"))!.status,'sent');
});

test('shared automatic continuations inherit their parent kind and contribute individual images',async t=>{
 for(const rootKind of ['ambient','mention','daily']){
  const f=await fixture(t),postId=await f.quote('20',[{id:'40',value:1}],'',rootKind==='daily');
  const parentId=`${rootKind}:parent`;
  await f.store.enqueue(parentId,rootKind,'11',{postId},NOW);
  await f.store.run("UPDATE outbox SET status='sent',message_id='900' WHERE id=?",[parentId]);
  await f.store.enqueue('continuation','quote_part','11',{postId,parentJobId:parentId,partIndex:1,
   quotePart:{version:1,postId,sourceAttachmentIds:['40'],attachments:[{attachmentId:'40',filename:'image.png',contentType:'image/png',size:3}]}},NOW);
  await f.run();assert.equal(f.state.sends.length,1);
  assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,1);
 }
});

test('a blocked archaeology candidate does not roll its hall cycle forward',async t=>{
 const f=await fixture(t),blocked=await f.quote('20',[{id:'40',value:1}],'',true),used=await f.quote('21',[{id:'41',value:2}],'',true);
 await f.enqueue('ambient','ambient:blocked',blocked);await f.run();
 await f.store.run('INSERT INTO archaeology(day,post_id,cycle,sent_at) VALUES (?,?,3,?)',['2026-11-10',used,NOW-86400000]);
 await f.store.run('INSERT INTO archaeology(day,post_id,cycle) VALUES (?,?,3)',[dayKey(NOW),blocked]);
 await f.store.enqueue('daily:blocked','daily','11',{postId:blocked,day:dayKey(NOW)},NOW);
 await f.run(NOW+1);
 assert.equal(f.state.sends.length,1);
 assert.deepEqual(await f.store.one('SELECT post_id,cycle FROM archaeology WHERE day=?',[dayKey(NOW)]),{post_id:blocked,cycle:3});
 assert.equal((await f.store.one<{cycle:number}>('SELECT MAX(cycle) AS cycle FROM archaeology'))!.cycle,3);
});

test('concurrent automatic and image-draw delivery cannot post the same image twice',{timeout:5000},async t=>{
 const f=await fixture(t),postId=await f.quote('20',[{id:'40',value:1}]);
 await f.enqueue('ambient','ambient:concurrent',postId);
 let entered!:()=>void,release!:()=>void;
 const ready=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
 let first=true;
 f.state.beforePost=async()=>{if(!first)return;first=false;entered();await gate;};
 const automatic=f.run();await ready;
 try{
  await f.enqueue('image_draw','image-draw:concurrent',postId,'40');
  await f.run(NOW+1,'image-draw:concurrent');
  assert.equal(f.state.sends.length,0,'the first POST remains deliberately blocked');
 }finally{f.state.beforePost=undefined;release();await automatic;}
 assert.equal(f.state.sends.length,1);
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,1);
});

test('an image draw queued before an automatic copy refreshes its image while preserving its person and time',async t=>{
 const f=await fixture(t),original=await f.quote('20',[{id:'40',value:1}]);
 const id='image-draw:refresh-after-ambient',period='星期六半夜';
 await queueImageDraw(f.store,f.client(),'10','refresh-after-ambient','11',period,NOW,'55');
 const initial=JSON.parse((await f.store.one<{payload:string}>('SELECT payload FROM outbox WHERE id=?',[id]))!.payload);
 assert.equal(initial.attachmentId,'40');
 // This draw is queued but not due while another feature displays its image.
 await f.store.run('UPDATE outbox SET next_at=? WHERE id=?',[NOW+60000,id]);
 await f.quote('21',[{id:'41',value:2}]);
 await f.quote('22',[{id:'42',value:2}]); // Same available image uploaded again.
 await f.quote('23',[{id:'43',value:1}]); // Same newly blocked image uploaded again.
 await f.enqueue('ambient','ambient:before-draw',original);await f.run();
 assert.equal(f.state.sends.length,1);
 assert.deepEqual(Array.from(f.state.sends[0]!.files[0]!),Array.from(bytes(1)));
 await f.store.run('UPDATE outbox SET next_at=? WHERE id=?',[NOW+1,id]);
 await f.run(NOW+1,id);await f.run(NOW+2,id);
 assert.equal(f.state.sends.length,2,'refresh and replay must produce only one public draw');
 const draw=f.state.sends[1]!;
 assert.equal(draw.body.content,`<@55>的${period}belike:`);
 assert.deepEqual(draw.body.allowed_mentions,{parse:[],users:['55'],replied_user:false});
 assert.deepEqual(Array.from(draw.files[0]!),Array.from(bytes(2)));
 const saved=JSON.parse((await f.store.one<{payload:string}>('SELECT payload FROM outbox WHERE id=?',[id]))!.payload);
 assert.equal(saved.targetUserId,initial.targetUserId);assert.equal(saved.period,initial.period);
 assert.equal(saved.memberSpecified,true);assert.equal(saved.roleId,null);
 assert.equal(saved.imageKey,`sha256:${hash(2)}`);
 assert.notEqual(saved.attachmentId,initial.attachmentId);
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,2);
});

test('blocked archaeology reselects an unused hall quote in the same cycle and never selects a fresh non-hall quote',async t=>{
 const f=await fixture(t),blocked=await f.quote('20',[{id:'40',value:1}],'近期已出現',true);
 const hall=await f.quote('21',[{id:'41',value:2}],'殿堂裡還沒出的原句',true);
 await f.quote('22',[{id:'42',value:3}],'這則沒有入殿堂');
 const used=await f.quote('23',[{id:'43',value:4}],'這輪已經考古過',true);
 await f.enqueue('ambient','ambient:before-archaeology',blocked);await f.run();
 await f.store.run('INSERT INTO archaeology(day,post_id,cycle,sent_at) VALUES (?,?,4,?)',['2026-11-10',used,NOW-86400000]);
 await f.store.run('INSERT INTO archaeology(day,post_id,cycle) VALUES (?,?,4)',[dayKey(NOW),blocked]);
 await f.store.enqueue('daily:reselect','daily','11',{postId:blocked,day:dayKey(NOW)},NOW);
 await f.run(NOW+1);
 assert.equal(f.state.sends.length,2);
 assert.equal(f.state.sends[1]!.body.content,'殿堂裡還沒出的原句');
 assert.deepEqual(Array.from(f.state.sends[1]!.files[0]!),Array.from(bytes(2)));
 assert.deepEqual(await f.store.one('SELECT post_id,cycle,sent_at FROM archaeology WHERE day=?',[dayKey(NOW)]),{post_id:hall,cycle:4,sent_at:NOW+1});
 assert.equal((await f.store.one<{cycle:number}>('SELECT MAX(cycle) AS cycle FROM archaeology'))!.cycle,4);
 assert.deepEqual(await f.store.one("SELECT post_id,kind FROM post_messages WHERE message_id='1002'"),{post_id:hall,kind:'daily'});
 assert.equal((await f.store.one<{status:string}>("SELECT status FROM outbox WHERE id='daily:reselect'"))!.status,'sent');
});

test('an uncertain archaeology send reconciles its old-day success before checking the new day',async t=>{
 const f=await fixture(t),postId=await f.quote('20',[{id:'40',value:1}],'',true);
 await f.enqueue('daily','daily:old-day-success',postId);f.state.failSends=1;await f.run();
 assert.equal(f.state.sends.length,1);
 assert.equal((await f.store.one<{status:string}>("SELECT status FROM outbox WHERE id='daily:old-day-success'"))!.status,'uncertain');
 assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,1);
 await f.run(NOW+86400000);
 assert.equal(f.state.sends.length,1,'an already visible old-day image must never be resent');
 assert.equal((await f.store.one<{status:string}>("SELECT status FROM outbox WHERE id='daily:old-day-success'"))!.status,'sent');
 assert.deepEqual(await f.store.one('SELECT image_key,sent_at FROM shared_image_deliveries'),{image_key:`sha256:${hash(1)}`,sent_at:NOW});
 assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,0);
});

for(const kind of ['ambient','mention','daily']as const)test(`an uncertain ${kind} send reconciles its visible image after its source is withdrawn`,async t=>{
 const f=await fixture(t),postId=await f.quote('20',[{id:'40',value:1}],'',kind==='daily');
 const id=`${kind}:withdrawn-after-send`;
 await f.enqueue(kind,id,postId);f.state.failSends=1;await f.run();
 assert.equal(f.state.sends.length,1);
 assert.equal((await f.store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[id]))!.status,'uncertain');
 assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,1);
 await f.store.run("UPDATE posts SET status='excluded' WHERE id=?",[postId]);
 await f.run(NOW+60000);
 assert.equal(f.state.sends.length,1,'withdrawal cannot turn an already visible copy into a new send');
 assert.equal((await f.store.one<{status:string}>('SELECT status FROM outbox WHERE id=?',[id]))!.status,'sent');
 assert.deepEqual(await f.store.one('SELECT image_key,sent_at FROM shared_image_deliveries'),{image_key:`sha256:${hash(1)}`,sent_at:NOW});
 assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,0);
});

test('an uncertain archaeology send reconciles its visible image after its hall entry becomes inactive',async t=>{
 const f=await fixture(t),postId=await f.quote('20',[{id:'40',value:1}],'',true);
 await f.enqueue('daily','daily:retired-after-send',postId);f.state.failSends=1;await f.run();
 assert.equal(f.state.sends.length,1);
 await f.store.run('UPDATE featured SET active=0 WHERE post_id=?',[postId]);
 await f.run(NOW+60000);
 assert.equal(f.state.sends.length,1);
 assert.equal((await f.store.one<{status:string}>("SELECT status FROM outbox WHERE id='daily:retired-after-send'"))!.status,'sent');
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,1);
 assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,0);
});

test('a stale delivery runner cannot release a replacement owner image claim after losing its revision and lease',async t=>{
 const f=await fixture(t),postId=await f.quote('20',[{id:'40',value:1}]),id='ambient:stolen-intent';
 await f.enqueue('ambient',id,postId);
 let stolen=false;
 class ReplacedIntentStore extends Store{
  override async run(sql:string,args:Bind[]=[]){
   if(!stolen&&sql.includes("UPDATE outbox SET status='sending'")){
    stolen=true;
    assert.equal((await f.store.all('SELECT * FROM shared_image_claims')).length,1,'the old runner has completed its atomic image claim');
    await f.store.run('UPDATE locks SET owner=? WHERE name=?',['replacement-owner',`delivery:${id}`]);
    await f.store.run('UPDATE outbox SET revision=revision+1 WHERE id=?',[id]);
   }
   return super.run(sql,args);
  }
 }
 const bounded=new ReplacedIntentStore(f.store.db,32),discord=f.client();
 await dispatch(bounded,discord,f.env,{bot_id:'99',ambient_enabled:'true'},NOW);
 assert.equal(stolen,true);assert.equal(f.state.sends.length,0);
 assert.deepEqual(await f.store.one('SELECT image_key,job_id FROM shared_image_claims'),{image_key:`sha256:${hash(1)}`,job_id:id});
 assert.equal((await f.store.one<{owner:string}>('SELECT owner FROM locks WHERE name=?',[`delivery:${id}`]))!.owner,'replacement-owner');
 assert.equal((await f.store.all('SELECT * FROM shared_image_deliveries')).length,0);
 assert.ok(bounded.queries+discord.requestsUsed+2<=50);
});

test('an unsent prior-day archaeology reservation does not consume its quote in the current cycle',async t=>{
 const f=await fixture(t),blocked=await f.quote('20',[{id:'40',value:1}],'近期圖片',true);
 const neverSent=await f.quote('21',[{id:'41',value:2}],'昨天沒發出去的原句',true);
 await f.enqueue('ambient','ambient:before-unsent-reservation',blocked);await f.run();
 await f.store.run('INSERT INTO archaeology(day,post_id,cycle) VALUES (?,?,5)',['2026-11-10',neverSent]);
 await f.store.run('INSERT INTO archaeology(day,post_id,cycle) VALUES (?,?,5)',[dayKey(NOW),blocked]);
 await f.store.enqueue('daily:reuse-unsent','daily','11',{postId:blocked,day:dayKey(NOW)},NOW);
 await f.run(NOW+1);
 assert.equal(f.state.sends.length,2);
 assert.equal(f.state.sends[1]!.body.content,'昨天沒發出去的原句');
 assert.deepEqual(await f.store.one('SELECT post_id,cycle,sent_at FROM archaeology WHERE day=?',[dayKey(NOW)]),{post_id:neverSent,cycle:5,sent_at:NOW+1});
 assert.deepEqual(await f.store.one('SELECT post_id,cycle,sent_at FROM archaeology WHERE day=?',['2026-11-10']),{post_id:neverSent,cycle:5,sent_at:null});
 assert.equal((await f.store.one<{cycle:number}>('SELECT MAX(cycle) AS cycle FROM archaeology'))!.cycle,5);
});
