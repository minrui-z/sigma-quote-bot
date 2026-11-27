import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {queueImageDraw,IMAGE_DRAW_PERIODS} from '../src/image-draw.ts';
import {DiscordClient,DiscordError,MAX_ATTACHMENT_BYTES,type DiscordMember,type DiscordRole} from '../src/discord/client.ts';
import {Store,type Bind} from '../src/store.ts';
import {createTestStore} from './helpers/d1.ts';

const NOW=Date.parse('2026-10-23T04:00:00Z');
const ROLE='451';
const role=(id=ROLE,name='馬鈴薯'):DiscordRole=>({id,name,position:1,permissions:'0',managed:false});
const member=(id:string,roles=[ROLE],bot=false):DiscordMember=>({user:{id,username:`private-${id}`,bot},roles});
function client(roles:DiscordRole[]=[role()],members:DiscordMember[]=[member('1001'),member('1002')]):DiscordClient{
 return {async getRoles(){return roles;},async listGuildMembers(){return members;}} as unknown as DiscordClient;
}
async function fixture(t:TestContext,withImage=true){
 const store=createTestStore();t.after(()=>store.db.close());
 await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES ('discord:22','33','原句不能出現在抽圖標題','https://discord.com/channels/10/11/22','quote',?,'posted')`,[NOW]);
 await store.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
  VALUES ('discord:22','10','11','22','33','private-author',?,?,1,1)`,[NOW-86400000,NOW]);
 if(withImage)await store.run(`INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES ('discord:22','44','one.png','image/png',3,0)`);
 return store;
}
async function payload(store:Store,id='interaction'){
 const row=await store.one<{payload:string;kind:string;channel_id:string;status:string}>('SELECT payload,kind,channel_id,status FROM outbox WHERE id=?',[`image-draw:${id}`]);
 assert.ok(row);assert.equal(row.kind,'image_draw');assert.equal(row.channel_id,'11');assert.equal(row.status,'pending');return JSON.parse(row.payload);
}
async function addImages(store:Store,count:number){
 for(let index=1;index<count;index++)await store.run(`INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES ('discord:22',?,?,'image/png',3,?)`,[String(44+index),`image-${index}.png`,index]);
}
function specifiedClient():DiscordClient{return{async getMember(){return member('2001',[]);}}as unknown as DiscordClient;}
async function markSent(store:Store,id:string,at:number){
 const saved=await payload(store,id),messageId=`sent:${id}`;
 await store.run("UPDATE outbox SET status='sent',message_id=? WHERE id=?",[messageId,`image-draw:${id}`]);
 await store.run("INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES (?,?,'11','image_draw',?)",[messageId,saved.postId,at]);
 const media=await store.one<{content_sha256:string|null}>('SELECT content_sha256 FROM quote_media WHERE post_id=? AND attachment_id=?',[saved.postId,saved.attachmentId]);
 const hash=saved.attachmentManifest?.[0]?.sha256??media?.content_sha256;
 const imageKey=hash?`sha256:${hash}`:`attachment:${saved.postId}:${saved.attachmentId}`;
 await store.run('INSERT INTO shared_image_deliveries(message_id,position,job_id,image_key,sent_at) VALUES (?,0,?,?,?)',[messageId,`image-draw:${id}`,imageKey,at]);
}
async function withRandom<T>(values:number[],work:()=>Promise<T>):Promise<{result:T;calls:number}>{
 const previous=Object.getOwnPropertyDescriptor(crypto,'getRandomValues');let calls=0;
 Object.defineProperty(crypto,'getRandomValues',{configurable:true,value:(array:Uint32Array)=>{assert.equal(array.length,1);assert.ok(calls<values.length,'unexpected crypto draw');array[0]=values[calls++]!;return array;}});
 try{return{result:await work(),calls};}finally{if(previous)Object.defineProperty(crypto,'getRandomValues',previous);else delete(crypto as unknown as Record<string,unknown>).getRandomValues;}
}

test('image draw queues one chosen person, exact requested period and exactly one durable image descriptor',async t=>{
 const store=await fixture(t);
 const {result,calls}=await withRandom([1],()=>queueImageDraw(store,client(),'10','interaction','11','  星期三下班後  ',NOW));
 assert.equal(result.flags,64);assert.equal(result.content,'好，等我一下。');assert.equal(calls,1);
 const saved=await payload(store);
 assert.equal(saved.targetUserId,'1002');assert.equal(saved.roleId,ROLE);assert.equal(saved.memberSpecified,false);assert.equal(saved.period,'星期三下班後');assert.equal(saved.attachmentId,'44');
 assert.deepEqual(saved.quotePart,{version:1,postId:'discord:22',content:'<@1002>的星期三下班後belike:',sourceAttachmentIds:['44'],attachments:[{attachmentId:'44',filename:'one.png',contentType:'image/png',size:3}]});
 assert.doesNotMatch(JSON.stringify(saved),/private-|https:|imageUrl|"data"|原句|members/);
 assert.equal((await store.all('SELECT * FROM draw_history')).length,0);assert.equal((await store.all('SELECT * FROM draw_responses')).length,0);assert.equal((await store.all('SELECT * FROM xp_events')).length,0);
});

test('the entire role roster is eligible with bots and members lacking the role excluded',async t=>{
 const store=await fixture(t),members=[member('901',[ROLE],true),member('902',[]),...Array.from({length:10},(_,index)=>member(String(1000+index)))],selected=[];
 for(let index=0;index<10;index++){
  await withRandom([index],()=>queueImageDraw(store,client([role()],members),'10',`fair-${index}`,'11','今天',NOW));
  selected.push((await payload(store,`fair-${index}`)).targetUserId);
  await markSent(store,`fair-${index}`,NOW+index);
  // These independent recipient draws intentionally reuse a one-image fixture.
  await store.run('DELETE FROM shared_image_deliveries');
 }
 assert.deepEqual(selected,Array.from({length:10},(_,index)=>String(1000+index)));
});

test('member pagination finishes before drawing and includes humans on later pages',async t=>{
 const store=await fixture(t),requests:Array<{after?:string;limit?:number}>=[];
 const first=Array.from({length:1000},(_,index)=>member(String(1000+index),index===0?[ROLE]:[]));
 const discord={async getRoles(){return[role()];},async listGuildMembers(_guild:string,options:{after?:string;limit?:number}){requests.push(options);return options.after?[member('2000')]:first;}} as unknown as DiscordClient;
 await withRandom([1],()=>queueImageDraw(store,discord,'10','pages','11','明天',NOW));
 assert.deepEqual(requests,[{limit:1000},{limit:1000,after:'1999'}]);assert.equal((await payload(store,'pages')).targetUserId,'2000');
});

test('an incomplete eight-page roster never draws from its partial list',async t=>{
 const store=await fixture(t);let pages=0;
 const discord={async getRoles(){return[role()];},async listGuildMembers(){return Array.from({length:1000},(_,index)=>member(String(1000+pages*1000+index),index===0?[ROLE]:[])).map((entry,index,array)=>{if(index===array.length-1)pages++;return entry;});}} as unknown as DiscordClient;
 const {result,calls}=await withRandom([],()=>queueImageDraw(store,discord,'10','incomplete','11','今天',NOW));
 assert.equal(pages,8);assert.equal(calls,0);assert.equal(result.flags,64);assert.match(result.content!,/名單還沒讀完/);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
});

test('duplicate members and a non-advancing page are rejected instead of biasing the roster',async t=>{
 for(const repeatedPage of [false,true]){
  const store=await fixture(t);let pages=0;
  const first=Array.from({length:1000},(_,index)=>member(String(1000+index)));
  const discord={async getRoles(){return[role()];},async listGuildMembers(){pages++;return repeatedPage?(pages===1?first:[member('1999'),member('2000')]):[member('1001'),member('1001')];}} as unknown as DiscordClient;
  const {result,calls}=await withRandom([],()=>queueImageDraw(store,discord,'10','duplicate','11','今天',NOW));
  assert.match(result.content!,/名單還沒讀完/);assert.equal(calls,0);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
 }
});

test('missing, duplicate and empty-human roles give clear private feedback and queue nothing',async t=>{
 for(const [roles,members,expected]of [
  [[],[member('1001')],/找不到.*馬鈴薯/],
  [[role(),role('123')],[member('1001')],/兩個以上/],
  [[role()],[member('1001',[ROLE],true),member('1002',[])],/沒有能抽的人/],
 ]as Array<[DiscordRole[],DiscordMember[],RegExp]>){
  const store=await fixture(t),result=await queueImageDraw(store,client(roles,members),'10','role-error','11','今天',NOW);
  assert.equal(result.flags,64);assert.match(result.content!,expected);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
 }
});

test('malformed member identities and role identifiers never enter a public mention descriptor',async t=>{
 for(const [roles,members]of [
  [[role('not-an-id')],[member('1001')]],
  [[role()],[member('1001> @everyone')]],
  [[role()],[{roles:[ROLE]}]],
 ]as Array<[DiscordRole[],DiscordMember[]]>){
  const store=await fixture(t),result=await queueImageDraw(store,client(roles,members),'10','bad-id','11','今天',NOW);
  assert.equal(result.flags,64);assert.match(result.content!,/名單還沒讀完/);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
 }
});

test('member read failures do not queue or expose tokens/provider messages',async t=>{
 const store=await fixture(t),discord={async getRoles(){return[role()];},async listGuildMembers(){throw new DiscordError('private-token https://secret.test',403);}} as unknown as DiscordClient;
 const result=await queueImageDraw(store,discord,'10','permission','11',undefined,NOW);
 assert.equal(result.flags,64);assert.match(result.content!,/讀不到馬鈴薯名單/);assert.doesNotMatch(result.content!,/private-token|https:/);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
});

test('time input is trimmed and restricted to one short printable string',async t=>{
 for(const period of [5,{},'', ' '.repeat(4),'甲'.repeat(81),'今天\n明天','今天\r','今天\t','今天\u0000','今天\u0085','今天\u2028']){
  const store=await fixture(t);let calls=0;
  const discord={async getRoles(){calls++;return[role()];}} as unknown as DiscordClient;
  const result=await queueImageDraw(store,discord,'10','bad-time','11',period,NOW);
  assert.equal(result.flags,64);assert.match(result.content!,/80 字內/);assert.equal(calls,0);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
 }
 const store=await fixture(t);await withRandom([0],()=>queueImageDraw(store,client(),'10','time-boundary','11','甲'.repeat(80),NOW));assert.equal((await payload(store,'time-boundary')).period.length,80);
});

test('omitted times use the natural vocabulary and rejection sampling avoids modulo bias',async t=>{
 const store=await fixture(t);
 const {calls}=await withRandom([0,0xffff_ffff,11],()=>queueImageDraw(store,client([role()],[member('1001')]),'10','random-time','11',undefined,NOW));
 assert.equal(calls,3);const saved=await payload(store,'random-time');assert.equal(saved.period,'退休後');assert.ok((IMAGE_DRAW_PERIODS as readonly string[]).includes(saved.period));
 const second=await fixture(t);const person=await withRandom([0xffff_ffff,2],()=>queueImageDraw(second,client([role()],[member('1001'),member('1002'),member('1003')]),'10','random-person','11','今天',NOW));
 assert.equal(person.calls,2);assert.equal((await payload(second,'random-person')).targetUserId,'1003');
});

test('every valid attachment, including all images on a multi-image quote, can be selected',async t=>{
 const store=await fixture(t);
 for(let index=1;index<4;index++)await store.run(`INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES ('discord:22',?,?,'image/png',3,?)`,[String(44+index),`${index}.png`,index]);
 let rank=0,visited=0;store.db.sqlite.function('random',()=>visited++===rank?-100:100);
 const selected=new Set<string>();
 for(rank=0;rank<4;rank++){visited=0;await withRandom([0],()=>queueImageDraw(store,client(),'10',`image-${rank}`,'11','今天',NOW));const saved=await payload(store,`image-${rank}`);selected.add(saved.attachmentId);assert.equal(saved.quotePart.attachments.length,1);assert.equal(saved.quotePart.sourceAttachmentIds.length,1);}
 assert.deepEqual([...selected].sort(),['44','45','46','47']);
});

test('image eligibility excludes text-only, withdrawn, missing, foreign and unsupported media',async t=>{
 const store=await fixture(t);
 const invalid=[['45','video/mp4',3],['46','image/png',0],['47','image/png',MAX_ATTACHMENT_BYTES+1],['48','image/png',null],['49','image/png',1.5]] as const;
 for(const [id,type,size]of invalid)await store.run(`INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES ('discord:22',?,'bad',?,?,1)`,[id,type,size]);
 await withRandom([0],()=>queueImageDraw(store,client(),'10','only-valid','11','今天',NOW));assert.equal((await payload(store,'only-valid')).attachmentId,'44');
 for(const reason of ['no-images','withdrawn','media-missing','foreign']){
  const empty=await fixture(t,reason!=='no-images');
  if(reason==='withdrawn')await empty.run("UPDATE posts SET status='excluded'");
  if(reason==='media-missing')await empty.run('UPDATE quote_sources SET media_missing=1');
  if(reason==='foreign')await empty.run("UPDATE quote_sources SET guild_id='999'");
  const result=await queueImageDraw(empty,client(),'10','empty','11','今天',NOW);assert.equal(result.flags,64);assert.match(result.content!,/圖庫現在沒東西/);assert.equal((await empty.all('SELECT * FROM outbox')).length,0);
 }
});

test('a replay reuses the persisted member, image and time without any new Discord or random read',async t=>{
 const store=await fixture(t);await withRandom([1,4],()=>queueImageDraw(store,client(),'10','once','11',undefined,NOW));
 const before=await payload(store,'once');
 const noDiscord=new Proxy({}, {get(){throw Error('replay must not read Discord');}}) as DiscordClient;
 const {result,calls}=await withRandom([],()=>queueImageDraw(store,noDiscord,'10','once','11',{invalid:true},NOW+60000));
 assert.equal(result.flags,64);assert.equal(calls,0);assert.deepEqual(await payload(store,'once'),before);assert.equal((await store.all('SELECT * FROM outbox')).length,1);
});

test('concurrent retries claim only one durable image draw intent',async t=>{
 const store=await fixture(t);
 await withRandom([0,1],()=>Promise.all([
  queueImageDraw(store,client(),'10','concurrent','11','今天',NOW),
  queueImageDraw(store,client(),'10','concurrent','11','明天',NOW),
 ]));
 assert.equal((await store.all('SELECT * FROM outbox')).length,1);const saved=await payload(store,'concurrent');assert.ok(['今天','明天'].includes(saved.period));
 assert.equal((await store.all('SELECT * FROM draw_history')).length,0);
});

test('a concurrent withdrawal or removed image cannot pass the durable insertion guard',async t=>{
 for(const change of ["UPDATE posts SET status='excluded'","DELETE FROM quote_media","UPDATE quote_sources SET media_missing=1"]){
  const store=await fixture(t);let changed=false;
  class WithdrawStore extends Store{override async one<T>(sql:string,args:Bind[]=[]):Promise<T|null>{if(!changed&&sql.includes('INSERT OR IGNORE INTO outbox')){changed=true;await store.db.prepare(change).run();}return super.one<T>(sql,args);}}
  const guarded=new WithdrawStore(store.db,1000),{result}=await withRandom([0],()=>queueImageDraw(guarded,client(),'10','withdraw-race','11','今天',NOW));
  assert.equal(changed,true);assert.equal(result.flags,64);assert.match(result.content!,/圖庫現在沒東西/);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
 }
});

test('unknown MIME and a file exactly at the supported size limit remain eligible',async t=>{
 const store=await fixture(t);await store.run('UPDATE quote_media SET content_type=NULL,size=?',[MAX_ATTACHMENT_BYTES]);
 await withRandom([0],()=>queueImageDraw(store,client(),'10','mime-null','11','今天',NOW));
 const saved=await payload(store,'mime-null');assert.equal(saved.attachmentId,'44');assert.equal(saved.quotePart.attachments[0].contentType,null);assert.equal(saved.quotePart.attachments[0].size,MAX_ATTACHMENT_BYTES);
});

test('a specified human without the potato role uses only one member lookup and no random draw',async t=>{
 const store=await fixture(t);let roleReads=0,memberReads=0,listReads=0;
 const discord={async getRoles(){roleReads++;return[role()];},async getMember(guild:string,id:string){assert.equal(guild,'10');assert.equal(id,'2001');memberReads++;return member(id,[]);},async listGuildMembers(){listReads++;throw Error('specified person must not enumerate the guild');}} as unknown as DiscordClient;
 const {result,calls}=await withRandom([],()=>queueImageDraw(store,discord,'10','specified','11','明天',NOW,'2001'));
 assert.equal(result.content,'好，等我一下。');assert.equal(result.flags,64);assert.equal(calls,0);assert.equal(roleReads,0);assert.equal(memberReads,1);assert.equal(listReads,0);
 const saved=await payload(store,'specified');assert.equal(saved.targetUserId,'2001');assert.equal(saved.roleId,null);assert.equal(saved.memberSpecified,true);assert.equal(saved.quotePart.content,'<@2001>的明天belike:');
});

test('a specified person works even when the potato role is missing, duplicated or unreadable',async t=>{
 for(const roles of [[],[role(),role('123')],null]){
  const store=await fixture(t);let roleReads=0,rosterReads=0,memberReads=0;
  const discord={async getRoles(){roleReads++;if(roles===null)throw new DiscordError('private role failure',503);return roles;},
   async getMember(guild:string,id:string){assert.equal(guild,'10');assert.equal(id,'2001');memberReads++;return{user:{id,username:'private-user',bot:false}};},
   async listGuildMembers(){rosterReads++;throw Error('never enumerate a specified member');}} as unknown as DiscordClient;
  const {result,calls}=await withRandom([],()=>queueImageDraw(store,discord,'10','no-role-needed','11','昨天',NOW,'2001'));
  assert.equal(result.content,'好，等我一下。');assert.equal(result.flags,64);assert.equal(calls,0);assert.equal(roleReads,0);assert.equal(rosterReads,0);assert.equal(memberReads,1);
  const saved=await payload(store,'no-role-needed');assert.equal(saved.roleId,null);assert.equal(saved.memberSpecified,true);assert.equal(saved.targetUserId,'2001');
 }
});

test('a specified person may still draw only the omitted time at random',async t=>{
 const store=await fixture(t);let memberReads=0;
 const discord={async getMember(){memberReads++;return member('2001',[]);}} as unknown as DiscordClient;
 const {result,calls}=await withRandom([5],()=>queueImageDraw(store,discord,'10','specified-time','11',undefined,NOW,'2001'));
 assert.equal(result.content,'好，等我一下。');assert.equal(calls,1);assert.equal(memberReads,1);
 const saved=await payload(store,'specified-time');assert.equal(saved.targetUserId,'2001');assert.equal(saved.period,'十年後');assert.equal(saved.quotePart.content,'<@2001>的十年後belike:');
});

test('specified bots, departed members and mismatched member responses get private feedback without a queued send',async t=>{
 for(const [read,expected]of [
  [async()=>member('2001',[],true),/找個真人/],
  [async()=>{throw new DiscordError('private member not found',404);},/不在伺服器/],
  [async()=>member('2002',[]),/資料現在讀不到/],
  [async()=>({roles:[]}),/資料現在讀不到/],
 ]as Array<[()=>Promise<unknown>,RegExp]>){
  const store=await fixture(t);let memberReads=0;
  const discord={async getMember(){memberReads++;return await read();}} as unknown as DiscordClient;
  const {result,calls}=await withRandom([],()=>queueImageDraw(store,discord,'10','invalid-specified','11','明天',NOW,'2001'));
  assert.equal(result.flags,64);assert.match(result.content!,expected);assert.doesNotMatch(result.content!,/private|https:/);assert.equal(calls,0);assert.equal(memberReads,1);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
 }
});

test('specified-member temporary and permission failures stay private and never queue a public message',async t=>{
 for(const status of [403,429,503]){
  const store=await fixture(t),discord={async getMember(){throw new DiscordError('private-token https://secret.test',status);}} as unknown as DiscordClient;
  const {result,calls}=await withRandom([],()=>queueImageDraw(store,discord,'10',`member-error-${status}`,'11',undefined,NOW,'2001'));
  assert.equal(result.flags,64);assert.match(result.content!,/讀不到這位成員/);assert.doesNotMatch(result.content!,/private-token|https:/);assert.equal(calls,0);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
 }
});

test('invalid specified member IDs are rejected before Discord lookups or random draws',async t=>{
 const store=await fixture(t);let lookups=0;
 const discord=new Proxy({}, {get(){lookups++;throw Error('invalid member must not read Discord');}}) as DiscordClient;
 for(const input of ['', '0','02001','-2001','2001> @everyone','18446744073709551616',2001,{},['2001']]){
  const {result,calls}=await withRandom([],()=>queueImageDraw(store,discord,'10','bad-specified','11','明天',NOW,input));
  assert.equal(result.flags,64);assert.match(result.content!,/成員從選單選/);assert.equal(calls,0);
 }
 assert.equal(lookups,0);assert.equal((await store.all('SELECT * FROM outbox')).length,0);
});

test('a specified-member receipt replays the saved selection even when a different member is now supplied',async t=>{
 const store=await fixture(t),discord={async getMember(){return member('2001',[]);}} as unknown as DiscordClient;
 await withRandom([],()=>queueImageDraw(store,discord,'10','specified-once','11','明天',NOW,'2001'));
 const before=await payload(store,'specified-once');
 const noDiscord=new Proxy({}, {get(){throw Error('replay must not read Discord');}}) as DiscordClient;
 const {result,calls}=await withRandom([],()=>queueImageDraw(store,noDiscord,'10','specified-once','11',undefined,NOW+60000,'2002'));
 assert.equal(result.content,'好，等我一下。');assert.equal(result.flags,64);assert.equal(calls,0);assert.deepEqual(await payload(store,'specified-once'),before);assert.equal((await store.all('SELECT * FROM outbox')).length,1);
});

test('the most recent seven successful image results are excluded from a larger pool',async t=>{
 const store=await fixture(t);await addImages(store,9);
 for(let index=0;index<7;index++){
  const image=String(44+index),id=`old-${index}`;
  await store.enqueue(`image-draw:${id}`,'image_draw','11',{postId:'discord:22',attachmentId:image},NOW-10000+index);
  await markSent(store,id,NOW-10000+index);
 }
 store.db.sqlite.function('random',()=>0);
 const result=await queueImageDraw(store,specifiedClient(),'10','recent-seven','11','今天',NOW,'2001');
 assert.equal(result.flags,64);assert.equal(result.content,'好，等我一下。');
 assert.ok(['51','52'].includes((await payload(store,'recent-seven')).attachmentId));
});

test('the seven-image exclusion remains strict even when a small pool has no unused image',async t=>{
 for(const count of [1,2,3,7,8,10]){
  const store=await fixture(t);await addImages(store,count);const previous:string[]=[];
  for(let index=0;index<18;index++){
   const id=`pool-${count}-${index}`,result=await queueImageDraw(store,specifiedClient(),'10',id,'11','今天',NOW+index,'2001');
   if(count<=7&&index>=count){
    assert.match(result.content!,/還在處理/);assert.equal(await store.one('SELECT id FROM outbox WHERE id=?',[`image-draw:${id}`]),null);
    continue;
   }
   assert.equal(result.content,'好，等我一下。');const chosen=(await payload(store,id)).attachmentId as string;
   const recent=previous.slice(-7);
   assert.ok(!recent.includes(chosen),`pool ${count}, recent ${recent}, chosen ${chosen}`);
   previous.push(chosen);await markSent(store,id,NOW+index);
  }
  if(count===1)assert.deepEqual(new Set(previous),new Set(['44']));
 }
});

test('recent history uses actual sent timestamps ahead of the original queue time',async t=>{
 const store=await fixture(t);await addImages(store,9);
 for(let index=0;index<8;index++){
  const id=`sent-order-${index}`,created=index===0?NOW-100000:NOW-1000+index;
  await store.enqueue(`image-draw:${id}`,'image_draw','11',{postId:'discord:22',attachmentId:String(44+index)},created);
  await markSent(store,id,index===0?NOW:NOW-(8-index)*1000);
 }
 store.db.sqlite.function('random',()=>0);
 await queueImageDraw(store,specifiedClient(),'10','sent-order','11','今天',NOW+1,'2001');
 assert.equal((await payload(store,'sent-order')).attachmentId,'45');
});

test('the recent window contains seven success events instead of reaching farther for seven distinct images',async t=>{
 const store=await fixture(t);await addImages(store,8);
 for(let index=0;index<8;index++){
  const id=`repeated-old-${index}`;
  await store.enqueue(`image-draw:${id}`,'image_draw','11',{postId:'discord:22',attachmentId:index===0?'44':'45'},NOW-1000+index);
  await markSent(store,id,NOW-1000+index);
 }
 store.db.sqlite.function('random',()=>0);
 await queueImageDraw(store,specifiedClient(),'10','seven-events','11','今天',NOW,'2001');
 assert.equal((await payload(store,'seven-events')).attachmentId,'44');
});

test('new images enter the available selection immediately without resetting the recent history',async t=>{
 const store=await fixture(t);await addImages(store,2);
 for(const [index,image]of ['44','45'].entries()){
  const id=`before-new-${index}`;
  await store.enqueue(`image-draw:${id}`,'image_draw','11',{postId:'discord:22',attachmentId:image},NOW-1000+index);
  await markSent(store,id,NOW-1000+index);
 }
 await store.run("INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES ('discord:22','46','new.png','image/png',3,2)");
 await queueImageDraw(store,specifiedClient(),'10','new-image','11','今天',NOW,'2001');
 assert.equal((await payload(store,'new-image')).attachmentId,'46');
});

test('pending, sending and uncertain image reservations never release the recent-result restriction',async t=>{
 for(const status of ['pending','sending','uncertain']){
  const store=await fixture(t);await addImages(store,2);
  await store.enqueue('image-draw:last-success','image_draw','11',{postId:'discord:22',attachmentId:'45'},NOW-2000);
  await markSent(store,'last-success',NOW-2000);
  await store.enqueue('image-draw:reserved','image_draw','11',{postId:'discord:22',attachmentId:'44'},NOW-1000);
  await store.run('UPDATE outbox SET status=? WHERE id=?',[status,'image-draw:reserved']);
  const result=await queueImageDraw(store,specifiedClient(),'10','blocked','11','今天',NOW,'2001');
  assert.equal(result.flags,64);assert.match(result.content!,/還在處理/);assert.equal(await store.one("SELECT id FROM outbox WHERE id='image-draw:blocked'"),null);
  await store.run("UPDATE outbox SET status='cancelled' WHERE id='image-draw:reserved'");
  await queueImageDraw(store,specifiedClient(),'10','after-cancel','11','今天',NOW+1,'2001');
  assert.equal((await payload(store,'after-cancel')).attachmentId,'44');
 }
});

test('simultaneous distinct interactions atomically reserve different images and never exceed the available pool',async t=>{
 const store=await fixture(t);await addImages(store,3);store.db.sqlite.function('random',()=>0);
 const results=await Promise.all(Array.from({length:4},(_,index)=>queueImageDraw(store,specifiedClient(),'10',`parallel-${index}`,'11','今天',NOW,'2001')));
 const jobs=await store.all<{payload:string}>("SELECT payload FROM outbox WHERE kind='image_draw'");
 assert.equal(jobs.length,3);assert.equal(new Set(jobs.map(job=>JSON.parse(job.payload).attachmentId)).size,3);
 assert.equal(results.filter(result=>result.content==='好，等我一下。').length,3);assert.equal(results.filter(result=>/還在處理/.test(result.content!)).length,1);
});

test('same-interaction replay preserves its image reservation even while every image is pending',async t=>{
 const store=await fixture(t);
 const requests=await Promise.all([queueImageDraw(store,specifiedClient(),'10','one-reservation','11','今天',NOW,'2001'),queueImageDraw(store,specifiedClient(),'10','one-reservation','11','明天',NOW,'2001')]);
 assert.equal((await store.all("SELECT * FROM outbox WHERE kind='image_draw'")).length,1);
 assert.ok(requests.every(result=>result.content==='好，等我一下。'));
 const saved=await payload(store,'one-reservation'),noDiscord=new Proxy({}, {get(){throw Error('replay must keep its receipt');}}) as DiscordClient;
 const result=await queueImageDraw(store,noDiscord,'10','one-reservation','11',undefined,NOW+1000,'2002');
 assert.equal(result.content,'好，等我一下。');assert.deepEqual(await payload(store,'one-reservation'),saved);
});

test('cancelled images do not consume successful history or remain permanently reserved',async t=>{
 const store=await fixture(t);store.db.sqlite.function('random',()=>0);
 await queueImageDraw(store,specifiedClient(),'10','failed','11','今天',NOW,'2001');
 await store.run("UPDATE outbox SET status='cancelled' WHERE id='image-draw:failed'");
 await queueImageDraw(store,specifiedClient(),'10','retry-image','11','今天',NOW+1,'2001');
 assert.equal((await payload(store,'retry-image')).attachmentId,'44');
 assert.equal((await store.all("SELECT * FROM outbox WHERE status='sent'")).length,0);
});

test('atomic descriptor filenames remain safe before the new intent is visible to a dispatcher',async t=>{
 for(const filename of ['one.png','正常.png','x/y.png','x\\y.png','bad\u0000.png','bad\u001f.png','bad\u007f.png','😀'.repeat(100)+'.png','']){
  const store=await fixture(t);await store.run('UPDATE quote_media SET filename=?',[filename]);
  await queueImageDraw(store,specifiedClient(),'10','filename','11','今天',NOW,'2001');
  const saved=await payload(store,'filename'),name=saved.quotePart.attachments[0].filename as string;
  assert.ok(name.length>0&&name.length<=180);assert.doesNotMatch(name,/[/\\\u0000-\u001f\u007f]/u);assert.equal(typeof saved.memberSpecified,'boolean');
  if(filename==='one.png'||filename==='正常.png')assert.equal(name,filename);
 }
});

test('identical uploads occupy one random slot instead of multiplying their draw weight',async t=>{
 const store=await fixture(t);await addImages(store,3);
 await store.run("UPDATE quote_media SET content_sha256=? WHERE attachment_id IN ('44','45')",['a'.repeat(64)]);
 await store.run("UPDATE quote_media SET content_sha256=? WHERE attachment_id='46'",['b'.repeat(64)]);
 const visited:string[]=[];
 store.db.sqlite.function('random',()=>{visited.push('candidate');return 0;});
 await queueImageDraw(store,specifiedClient(),'10','same-bytes','11','今天',NOW,'2001');
 assert.equal(visited.length,2,'two different images should have two random tickets');
 assert.equal((await payload(store,'same-bytes')).imageKey,`sha256:${'a'.repeat(64)}`);
});

test('recent and reserved images exclude identical uploads across different source messages',async t=>{
 for(const status of ['sent','pending','sending','uncertain']){
  const store=await fixture(t);await addImages(store,2);
  await store.run("UPDATE quote_media SET content_sha256=? WHERE attachment_id='44'",['a'.repeat(64)]);
  await store.run("INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES ('discord:23','33','','https://discord.com/channels/10/11/23','quote',?,'posted')",[NOW]);
  await store.run("INSERT INTO quote_sources SELECT 'discord:23',guild_id,channel_id,'23',author_id,author_name,original_at,collected_at,historical,baseline_complete,media_missing,media_retry_at FROM quote_sources WHERE post_id='discord:22'");
  await store.run("INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position,content_sha256) VALUES ('discord:23','99','duplicate.png','image/png',3,0,?)",['a'.repeat(64)]);
  await store.enqueue('image-draw:old-copy','image_draw','11',{postId:'discord:23',attachmentId:'99'},NOW-1000);
  if(status==='sent')await markSent(store,'old-copy',NOW-1000);
  else await store.run('UPDATE outbox SET status=? WHERE id=?',[status,'image-draw:old-copy']);
  store.db.sqlite.function('random',()=>0);
  await queueImageDraw(store,specifiedClient(),'10',`avoid-${status}`,'11','今天',NOW,'2001');
  assert.equal((await payload(store,`avoid-${status}`)).attachmentId,'45',`exclude duplicate ${status} upload`);
 }
});

test('legacy manifest receipts keep both contents excluded even when only two different images remain',async t=>{
 const store=await fixture(t);await addImages(store,3);
 await store.run("UPDATE quote_media SET content_sha256=? WHERE attachment_id IN ('44','45')",['a'.repeat(64)]);
 await store.run("UPDATE quote_media SET content_sha256=? WHERE attachment_id='46'",['b'.repeat(64)]);
 for(const [index,hash]of ['a','b'].entries()){
  const id=`legacy-hash-${index}`;
  await store.enqueue(`image-draw:${id}`,'image_draw','11',{postId:'discord:22',attachmentId:String(index),attachmentManifest:[{filename:'image.png',size:3,sha256:hash.repeat(64)}]},NOW-1000+index);
  await markSent(store,id,NOW-1000+index);
 }
 const result=await queueImageDraw(store,specifiedClient(),'10','content-small-pool','11','今天',NOW,'2001');
 assert.match(result.content!,/還在處理/);
 assert.equal(await store.one("SELECT id FROM outbox WHERE id='image-draw:content-small-pool'"),null);
});

test('images sent by ambient, mention and daily outputs also block the next image draw',async t=>{
 for(const kind of ['ambient','mention','daily']){
  const store=await fixture(t);await addImages(store,2);
  await store.run("UPDATE quote_media SET content_sha256=? WHERE attachment_id='44'",['a'.repeat(64)]);
  await store.run('INSERT INTO shared_image_deliveries(message_id,position,job_id,image_key,sent_at) VALUES (?,0,?,?,?)',[`sent:${kind}`,`${kind}:old`,`sha256:${'a'.repeat(64)}`,NOW-1000]);
  store.db.sqlite.function('random',()=>0);
  await queueImageDraw(store,specifiedClient(),'10',`after-${kind}`,'11','今天',NOW,'2001');
  assert.equal((await payload(store,`after-${kind}`)).attachmentId,'45');
 }
});

test('seven individual images across mixed features remain excluded after later text-only messages',async t=>{
 const store=await fixture(t);await addImages(store,8);
 for(let index=0;index<7;index++){
  const kind=['ambient','mention','daily','image_draw'][index%4]!;
  await store.run('INSERT INTO shared_image_deliveries(message_id,position,job_id,image_key,sent_at) VALUES (?,?,?,?,?)',[`mixed:${index}`,index%3,`${kind}:multi-${Math.floor(index/3)}`,`attachment:discord:22:${44+index}`,NOW-1000+index]);
 }
 for(let index=0;index<10;index++){
  await store.enqueue(`text-only:${index}`,'mention','11',{postId:'discord:22',attachmentManifest:[],contentSnapshot:'只有文字'},NOW+index);
  await store.run("UPDATE outbox SET status='sent',message_id=? WHERE id=?",[`text-message:${index}`,`text-only:${index}`]);
 }
 store.db.sqlite.function('random',()=>0);
 await queueImageDraw(store,specifiedClient(),'10','after-texts','11','今天',NOW+100,'2001');
 assert.equal((await payload(store,'after-texts')).attachmentId,'51');
 assert.equal((await store.one<{count:number}>('SELECT COUNT(*) AS count FROM shared_recent_images'))!.count,7);
});
