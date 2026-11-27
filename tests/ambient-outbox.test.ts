import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {DiscordClient,type DiscordMessage} from '../src/discord/client.ts';
import {dispatch} from '../src/outbox.ts';
import {Store} from '../src/store.ts';
import {createVoteRuns,scanVotes,finishVoteRun} from '../src/voting.ts';
import {dayKey,weekKey} from '../src/domain/time.ts';
import type {Env} from '../src/types.ts';
import {createTestStore} from './helpers/d1.ts';

const NOW=Date.parse('2026-10-19T05:00:00Z');
const signed=(id:string)=>`https://cdn.discordapp.com/attachments/11/${id}/image.png?ex=fresh&hm=private`;
const fetcher=(handler:(url:string,init?:RequestInit)=>Promise<Response>):typeof fetch=>handler as typeof fetch;
const message=(id:string,content='',extra:Partial<DiscordMessage>={}):DiscordMessage=>({id,channel_id:'11',author:{id:'99',bot:true},content,timestamp:new Date(NOW).toISOString(),edited_timestamp:null,...extra});
async function setup(t:TestContext,text='這句真的不是我講的。',image=false){
 const store=createTestStore();t.after(()=>store.db.close());
 await store.run('INSERT INTO chat_channels(channel_id,enabled) VALUES (?,1)',['11']);
 await store.run('INSERT INTO posts(id,author,text,url,kind,first_seen,status,channel_id,message_id,delivered_at,week) VALUES (?,?,?,?,?,?,?,?,?,?,?)',['discord:22','33',text,'https://discord.com/channels/10/11/22','quote',NOW,'posted','11','22',NOW,weekKey(NOW)]);
 await store.run('INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete) VALUES (?,?,?,?,?,?,?,?,?,?)',['discord:22','10','11','22','33','source author',NOW-86400000,NOW,1,1]);
 if(image)await store.run('INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,?,?,?,?,?)',['discord:22','44','image.png','image/png',3,0]);
 const env:Env={DB:store.db,TASKS:{async run(){}},DISCORD_BOT_TOKEN:'token',DISCORD_APPLICATION_ID:'99',DISCORD_PUBLIC_KEY:'',DISCORD_GUILD_ID:'10'};
 await store.enqueue('ambient:test','ambient','11',{postId:'discord:22'},NOW);
 return {store,env,text};
}

test('ambient sends a valid non-hall quote without changing manual draw history',async t=>{
 const {store,env,text}=await setup(t);let sends=0;
 const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(_url,init)=>{
  sends++;assert.equal(init?.method,'POST');const body=JSON.parse(String(init?.body));
  assert.equal(body.content,text);assert.deepEqual(body.allowed_mentions,{parse:[],replied_user:false});assert.equal(body.embeds,undefined);
  return Response.json(message('101',body.content));
 })});
 const bounded=new Store(store.db,32);const owner=await bounded.lock('ambient-test',NOW);await bounded.settings();
 await dispatch(bounded,client,env,{bot_id:'99',ambient_enabled:'true'},NOW);if(owner)await bounded.unlock('ambient-test',owner);
 assert.equal(sends,1);assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='ambient:test'"),{status:'sent',message_id:'101'});
 assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='101'"),{post_id:'discord:22',kind:'ambient'});
 assert.equal((await store.all('SELECT * FROM draw_history')).length,0);assert.equal((await store.all('SELECT * FROM draw_responses')).length,0);
 assert.ok(bounded.queries+client.requestsUsed+1<=50);
});

test('ambient pure images use refreshed source attachments and normal multipart without a hall row',async t=>{
 const {store,env}=await setup(t,'',true);let sends=0,reads=0;
 const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(url,init)=>{
  if(url.includes('cdn.discordapp.com')){reads++;assert.equal(new Headers(init?.headers).has('Authorization'),false);return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});}
  if(init?.method==='GET')return Response.json(message('22','',{author:{id:'33'},attachments:[{id:'44',filename:'image.png',content_type:'image/png',size:3,url:signed('44')}]}));
  sends++;assert.ok(init?.body instanceof FormData);const body=JSON.parse(String(init.body.get('payload_json')));assert.equal(body.content,undefined);assert.equal(body.embeds,undefined);assert.deepEqual(body.allowed_mentions,{parse:[],replied_user:false});
  assert.equal((init.body.get('files[0]') as File).size,3);return Response.json(message('101','',{attachments:[{id:'144',filename:'image.png',content_type:'image/png',size:3,url:signed('144')}]}));
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'true'},NOW);
 assert.equal(sends,1);assert.equal(reads,1);assert.equal(client.requestsUsed,3);
 assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='ambient:test'"))!.status,'sent');
});

test('ambient multipart copies keep one quote identity and every part contributes votes',async t=>{
 const {store,env}=await setup(t,'甲'.repeat(2000)+'後面這句。',true);let sends=0;
 const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(url,init)=>{
  if(url.includes('cdn.discordapp.com'))return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
  if(init?.method==='GET')return Response.json(message('22','',{author:{id:'33'},attachments:[{id:'44',filename:'image.png',content_type:'image/png',size:3,url:signed('44')}]}));
  sends++;const body=init?.body instanceof FormData?JSON.parse(String(init.body.get('payload_json'))):JSON.parse(String(init?.body));assert.equal(body.content,sends===1?'甲'.repeat(2000):'後面這句。');return Response.json(message(String(100+sends),body.content));
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'true'},NOW);assert.equal(sends,1);
 const child=await store.one<{payload:string}>("SELECT payload FROM outbox WHERE kind='quote_part'");assert.equal(JSON.parse(child!.payload).parentJobId,'ambient:test');
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'true'},NOW+60000);assert.equal(sends,2);
 assert.deepEqual(await store.all("SELECT message_id,post_id,kind FROM post_messages WHERE message_id<>'22' ORDER BY message_id"),[{message_id:'101',post_id:'discord:22',kind:'ambient'},{message_id:'102',post_id:'discord:22',kind:'quote_part'}]);
 const users:Record<string,Array<{id:string;bot?:boolean}>>={'22':[{id:'7'},{id:'8'}],'101':[{id:'7'},{id:'robot',bot:true}],'102':[{id:'7'},{id:'9'},{id:'10'}]};
 const voter={async getMessage(_channel:string,id:string){return message(id,'',{reactions:[{emoji:{id:null,name:'⭐'},count:users[id]!.length}]});},async getReactionUsers(_channel:string,id:string){return users[id]!;}} as unknown as DiscordClient;
 await createVoteRuns(store,NOW+120000);
 for(let index=0;index<6;index++){await scanVotes(store,voter,NOW+120000+index);await finishVoteRun(store,NOW+120000+index);if(!await store.one("SELECT id FROM vote_runs WHERE status='pending'"))break;}
 assert.deepEqual(await store.one("SELECT post_id,votes FROM scores WHERE post_id='discord:22'"),{post_id:'discord:22',votes:6});
 assert.equal((await store.all('SELECT * FROM draw_history')).length,0);
});

test('withdrawn, missing-source and temporarily unavailable quotes never escape through ambient jobs',async t=>{
 for(const reason of ['withdrawn','no-source','media-missing']){
  const {store,env}=await setup(t);
  if(reason==='withdrawn')await store.run("UPDATE posts SET status='excluded' WHERE id='discord:22'");
  if(reason==='no-source')await store.run("DELETE FROM quote_sources WHERE post_id='discord:22'");
  if(reason==='media-missing')await store.run("UPDATE quote_sources SET media_missing=1 WHERE post_id='discord:22'");
  let calls=0;const client=new DiscordClient('token',{fetcher:fetcher(async()=>{calls++;throw Error('ineligible ambient quote must not send');})});
  await dispatch(store,client,env,{bot_id:'99',ambient_enabled:'true'},NOW);assert.equal(calls,0);
  assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='ambient:test'"))!.status,'cancelled');
 }
});

test('an unavailable ambient pure-image quote cancels quietly without a substitute public message',async t=>{
 const {store,env}=await setup(t,'',true);let sends=0;
 const client=new DiscordClient('token',{fetcher:fetcher(async(_url,init)=>{if(init?.method==='POST')sends++;return new Response('',{status:404});})});
 await dispatch(store,client,env,{bot_id:'99',ambient_enabled:'true'},NOW);assert.equal(sends,0);
 assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='ambient:test'"))!.status,'cancelled');
 assert.equal((await store.all("SELECT * FROM outbox WHERE kind='notice'")).length,0);
});

test('ambient uncertain image sends reconcile the existing copy and do not post it twice',async t=>{
 const {store,env}=await setup(t,'',true);let sends=0;
 const posted=message('101','',{attachments:[{id:'144',filename:'image.png',content_type:'image/png',size:3,url:signed('144')}]});
 const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(url,init)=>{
  if(url.includes('cdn.discordapp.com'))return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
  if(url.includes('/messages?'))return Response.json([posted]);
  if(init?.method==='GET')return Response.json(message('22','',{author:{id:'33'},attachments:[{id:'44',filename:'image.png',content_type:'image/png',size:3,url:signed('44')}]}));
  sends++;return new Response('',{status:503});
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'true'},NOW);assert.equal(sends,1);
 assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='ambient:test'"))!.status,'uncertain');
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'true'},NOW+60000);assert.equal(sends,1);
 assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='ambient:test'"),{status:'sent',message_id:'101'});
 assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='101'"),{post_id:'discord:22',kind:'ambient'});
});

test('hall-only jobs still reject non-featured quotes after ambient delivery is enabled',async t=>{
 const {store,env}=await setup(t);await store.run("UPDATE outbox SET status='cancelled' WHERE id='ambient:test'");
 for(const kind of ['daily','weekly','bubble'])await store.enqueue(`hall:${kind}`,kind,'11',{postId:'discord:22',day:dayKey(NOW),replyTo:'55'},NOW);
 let calls=0;const client=new DiscordClient('token',{fetcher:fetcher(async()=>{calls++;throw Error('hall-only job unexpectedly sent');})});
 await dispatch(store,client,env,{bot_id:'99',ambient_enabled:'true'},NOW);await dispatch(store,client,env,{bot_id:'99',ambient_enabled:'true'},NOW);
 assert.equal(calls,0);assert.equal((await store.all("SELECT id FROM outbox WHERE id LIKE 'hall:%' AND status='cancelled'")).length,3);
});

test('disabled or unset ambient settings cancel pending quotes without any Discord requests',async t=>{
 for(const enabled of [undefined,'false']){
  const {store,env}=await setup(t);let calls=0;
  const client=new DiscordClient('token',{fetcher:fetcher(async()=>{calls++;return Response.json(message('101'));})});
  await dispatch(store,client,env,{bot_id:'99',...(enabled===undefined?{}:{ambient_enabled:enabled})},NOW);
  assert.equal(calls,0);assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='ambient:test'"))!.status,'cancelled');
  assert.equal((await store.all("SELECT * FROM post_messages WHERE message_id<>'22'")).length,0);
 }
});

for(const status of ['sending','uncertain'])test(`disabled ambient ${status} work records an existing delivery without sending again`,async t=>{
 const {store,env,text}=await setup(t);let sends=0,reads=0;
 await store.run("UPDATE outbox SET status=?,attempted_at=?,attempts=1,payload=? WHERE id='ambient:test'",[status,NOW,JSON.stringify({postId:'discord:22',contentSnapshot:text,attachmentManifest:[]})]);
 const client=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
  if(init?.method==='GET'){reads++;assert.match(url,/\/messages\?/);return Response.json([message('101',text)]);}
  sends++;return Response.json(message('102',text));
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'false'},NOW+1000);
 assert.equal(reads,1);assert.equal(sends,0);
 assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='ambient:test'"),{status:'sent',message_id:'101'});
 assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='101'"),{post_id:'discord:22',kind:'ambient'});
});

for(const status of ['sending','uncertain'])test(`disabled ambient ${status} work cancels after proving its delivery absent`,async t=>{
 const {store,env,text}=await setup(t);let sends=0,reads=0;
 await store.run("UPDATE outbox SET status=?,attempted_at=?,attempts=1,payload=? WHERE id='ambient:test'",[status,NOW,JSON.stringify({postId:'discord:22',contentSnapshot:text,attachmentManifest:[]})]);
 const client=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
  if(init?.method==='GET'){reads++;assert.match(url,/\/messages\?/);return Response.json([]);}
  sends++;return Response.json(message('101',text));
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'false'},NOW+1000);
 assert.equal(reads,1);assert.equal(sends,0);
 assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='ambient:test'"),{status:'cancelled',message_id:null});
});

test('turning ambient off preserves continuation of an already delivered multipart quote',async t=>{
 const {store,env}=await setup(t,'甲'.repeat(2000)+'後面這句。',true);let sends=0;
 const client=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
  if(url.includes('cdn.discordapp.com'))return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
  if(init?.method==='GET')return Response.json(message('22','',{author:{id:'33'},attachments:[{id:'44',filename:'image.png',content_type:'image/png',size:3,url:signed('44')}]}));
  sends++;const body=init?.body instanceof FormData?JSON.parse(String(init.body.get('payload_json'))):JSON.parse(String(init?.body));
  assert.equal(body.content,sends===1?'甲'.repeat(2000):'後面這句。');return Response.json(message(String(100+sends),body.content));
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'true'},NOW);assert.equal(sends,1);
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'false'},NOW+60000);assert.equal(sends,2);
 assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE kind='quote_part'"),{status:'sent',message_id:'102'});
});

test('disabled ambient waits for a complete uncertain history scan before cancelling an absent send',async t=>{
 const {store,env,text}=await setup(t);let sends=0,reads=0;
 await store.run("UPDATE outbox SET status='uncertain',attempted_at=?,attempts=1,payload=? WHERE id='ambient:test'",[NOW,JSON.stringify({postId:'discord:22',contentSnapshot:text,attachmentManifest:[]})]);
 const page=Array.from({length:100},(_,index)=>message(String(400-index),'別的訊息'));
 const client=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
  if(init?.method==='GET'){reads++;return Response.json(new URL(url).searchParams.has('before')?[]:page);}
  sends++;return Response.json(message('101',text));
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'false'},NOW+1000);
 const partial=(await store.one<{status:string;payload:string}>("SELECT status,payload FROM outbox WHERE id='ambient:test'"))!;
 assert.equal(partial.status,'uncertain');assert.equal(JSON.parse(partial.payload).reconcileBefore,'301');assert.equal(sends,0);
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99',ambient_enabled:'false'},NOW+61000);
 assert.equal(reads,2);assert.equal(sends,0);assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='ambient:test'"))!.status,'cancelled');
});
