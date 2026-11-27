import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {DiscordClient,type DiscordMessage} from '../src/discord/client.ts';
import {dispatch} from '../src/outbox.ts';
import {Store} from '../src/store.ts';
import {createVoteRuns,scanVotes,finishVoteRun} from '../src/voting.ts';
import {weekKey} from '../src/domain/time.ts';
import type {Env} from '../src/types.ts';
import {createTestStore} from './helpers/d1.ts';

const NOW=Date.parse('2026-10-19T09:00:00Z');
const signed=(id:string)=>`https://cdn.discordapp.com/attachments/11/${id}/image.png?ex=fresh&hm=private`;
const fetcher=(handler:(url:string,init?:RequestInit)=>Promise<Response>):typeof fetch=>handler as typeof fetch;
const message=(id:string,content='',extra:Partial<DiscordMessage>={}):DiscordMessage=>({id,channel_id:'11',author:{id:'99',bot:true},content,timestamp:new Date(NOW).toISOString(),edited_timestamp:null,...extra});
async function setup(t:TestContext,text='這句別跟人家說是我講的。',image=false){
 const store=createTestStore();t.after(()=>store.db.close());
 await store.run('INSERT INTO posts(id,author,text,url,kind,first_seen,status,channel_id,message_id,delivered_at,week) VALUES (?,?,?,?,?,?,?,?,?,?,?)',['discord:22','33',text,'https://discord.com/channels/10/11/22','quote',NOW,'posted','11','22',NOW,weekKey(NOW)]);
 await store.run('INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete) VALUES (?,?,?,?,?,?,?,?,?,?)',['discord:22','10','11','22','33','source author',NOW-86400000,NOW,1,1]);
 if(image)await store.run('INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,?,?,?,?,?)',['discord:22','44','image.png','image/png',3,0]);
 const env:Env={DB:store.db,TASKS:{async run(){}},DISCORD_BOT_TOKEN:'token',DISCORD_APPLICATION_ID:'99',DISCORD_PUBLIC_KEY:'',DISCORD_GUILD_ID:'10'};
 await store.enqueue('mention:55','mention','11',{postId:'discord:22',replyTo:'55'},NOW);
 return{store,env,text};
}

test('TAG replies dispatch a non-featured quote while preserving plain text and a silent reply reference',async t=>{
 const {store,env,text}=await setup(t);let sends=0;
 const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(_url,init)=>{
  sends++;assert.equal(init?.method,'POST');const body=JSON.parse(String(init?.body));
  assert.equal(body.content,text);assert.deepEqual(body.allowed_mentions,{parse:[],replied_user:false});
  assert.deepEqual(body.message_reference,{message_id:'55',fail_if_not_exists:false});assert.equal(body.embeds,undefined);
  return Response.json(message('101',body.content,{message_reference:{message_id:'55'}}));
 })});
 const bounded=new Store(store.db,32);await dispatch(bounded,client,env,{bot_id:'99'},NOW);
 assert.equal(sends,1);assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='mention:55'"),{status:'sent',message_id:'101'});
 assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='101'"),{post_id:'discord:22',kind:'mention'});
 assert.equal((await store.all('SELECT * FROM featured')).length,0);
 assert.equal((await store.all('SELECT * FROM draw_history')).length,0);
 assert.ok(bounded.queries+client.requestsUsed+1<=50);
});

test('non-featured pure-image TAG replies refresh their CDN URL and upload a normal attachment',async t=>{
 const {store,env}=await setup(t,'',true);let sends=0,images=0;
 const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(url,init)=>{
  if(url.includes('cdn.discordapp.com')){images++;assert.equal(url,signed('44'));assert.equal(new Headers(init?.headers).has('Authorization'),false);return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});}
  if(init?.method==='GET')return Response.json(message('22','',{author:{id:'33'},attachments:[{id:'44',filename:'image.png',content_type:'image/png',size:3,url:signed('44')}]}));
  sends++;assert.ok(init?.body instanceof FormData);const body=JSON.parse(String(init.body.get('payload_json')));
  assert.equal(body.content,undefined);assert.equal(body.embeds,undefined);assert.deepEqual(body.message_reference,{message_id:'55',fail_if_not_exists:false});assert.deepEqual(body.allowed_mentions,{parse:[],replied_user:false});
  assert.deepEqual(body.attachments,[{id:0,filename:'image.png'}]);assert.equal((init.body.get('files[0]') as File).size,3);
  return Response.json(message('101','',{message_reference:{message_id:'55'},attachments:[{id:'144',filename:'image.png',size:3,url:signed('144')}]}));
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW);assert.equal(sends,1);assert.equal(images,1);
 assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='mention:55'"),{status:'sent',message_id:'101'});
 assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='101'"),{post_id:'discord:22',kind:'mention'});
});

test('TAG replies reject withdrawn, media-missing or missing-source quotes without any Discord request',async t=>{
 for(const reason of ['withdrawn','media-missing','no-source']){
  const {store,env}=await setup(t);
  if(reason==='withdrawn')await store.run("UPDATE posts SET status='excluded' WHERE id='discord:22'");
  if(reason==='media-missing')await store.run("UPDATE quote_sources SET media_missing=1 WHERE post_id='discord:22'");
  if(reason==='no-source')await store.run("DELETE FROM quote_sources WHERE post_id='discord:22'");
  let calls=0;const client=new DiscordClient('token',{fetcher:fetcher(async()=>{calls++;throw Error('ineligible quote should not read or send Discord');})});
  await dispatch(store,client,env,{bot_id:'99'},NOW);assert.equal(calls,0);
  assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='mention:55'"))!.status,'cancelled');
 }
});

test('a vanished pure image TAG reply cancels silently instead of posting fallback operational text',async t=>{
 const {store,env}=await setup(t,'',true);let sends=0;
 const client=new DiscordClient('token',{fetcher:fetcher(async(_url,init)=>{if(init?.method==='POST')sends++;return new Response('',{status:404});})});
 await dispatch(store,client,env,{bot_id:'99'},NOW);assert.equal(sends,0);
 assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='mention:55'"))!.status,'cancelled');
 assert.equal((await store.all("SELECT * FROM outbox WHERE kind='notice'")).length,0);
});

test('a TAG reply contributes reactions to its source quote even while absent from the hall',async t=>{
 const {store,env,text}=await setup(t);
 const client=new DiscordClient('token',{fetcher:fetcher(async()=>Response.json(message('101',text,{message_reference:{message_id:'55'}})))});
 await dispatch(store,client,env,{bot_id:'99'},NOW);
 const users:Record<string,Array<{id:string;bot?:boolean}>>={'22':[{id:'7'},{id:'8'}],'101':[{id:'7'},{id:'99',bot:true}]};
 const voter={async getMessage(_channel:string,id:string){return message(id,'',{reactions:[{emoji:{id:null,name:'⭐'},count:users[id]!.length}]});},async getReactionUsers(_channel:string,id:string){return users[id]!;}} as unknown as DiscordClient;
 await createVoteRuns(store,NOW+60000);
 for(let index=0;index<5;index++){await scanVotes(store,voter,NOW+60000+index);await finishVoteRun(store,NOW+60000+index);if(!await store.one("SELECT id FROM vote_runs WHERE status='pending'"))break;}
 assert.deepEqual(await store.one("SELECT post_id,votes FROM scores WHERE post_id='discord:22'"),{post_id:'discord:22',votes:3});
 assert.equal((await store.all('SELECT * FROM featured')).length,0);assert.equal((await store.all('SELECT * FROM draw_history')).length,0);
});

test('an uncertain TAG reply recovers its nonce instead of sending the same quote a second time',async t=>{
 const {store,env,text}=await setup(t);let sends=0,nonce:string|undefined;
 const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(url,init)=>{
  if(init?.method==='GET'){assert.match(url,/\/messages\?/);return Response.json([message('101',text,{nonce,message_reference:{message_id:'55'}})]);}
  sends++;const body=JSON.parse(String(init?.body));assert.equal(body.enforce_nonce,true);assert.match(body.nonce,/^[a-f0-9]{24}$/);nonce=body.nonce;
  return new Response('',{status:503});
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW);assert.equal(sends,1);
 assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='mention:55'"))!.status,'uncertain');
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW+60000);assert.equal(sends,1);
 assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='mention:55'"),{status:'sent',message_id:'101'});
 assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='101'"),{post_id:'discord:22',kind:'mention'});
});

test('uncertain pure-image TAG replies recover matching attachment bytes when Discord history omits nonce',async t=>{
 const {store,env}=await setup(t,'',true);let sends=0;
 const delivered=message('101','',{message_reference:{message_id:'55'},attachments:[{id:'144',filename:'image.png',size:3,url:signed('144')}]});
 const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(url,init)=>{
  if(url.includes('cdn.discordapp.com'))return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
  if(url.includes('/messages?'))return Response.json([delivered]);
  if(init?.method==='GET')return Response.json(message('22','',{author:{id:'33'},attachments:[{id:'44',filename:'image.png',content_type:'image/png',size:3,url:signed('44')}]}));
  sends++;return new Response('',{status:503});
 })});
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW);assert.equal(sends,1);
 await dispatch(new Store(store.db,32),client,env,{bot_id:'99'},NOW+60000);assert.equal(sends,1);
 assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='mention:55'"),{status:'sent',message_id:'101'});
});
