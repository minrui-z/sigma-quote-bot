import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { ambientMessageStatement, queueAmbientMessage } from '../src/ambient.ts';
import { pollChat } from '../src/chat.ts';
import { DiscordClient, type DiscordMessage } from '../src/discord/client.ts';
import { Store } from '../src/store.ts';
import { createTestStore } from './helpers/d1.ts';

const NOW=Date.parse('2026-10-19T08:00:00Z');
type TestStore=ReturnType<typeof createTestStore>;
async function setup(t:TestContext, threshold=5, count=0) {
 const store=createTestStore();t.after(()=>store.db.close());
 await store.run("INSERT INTO chat_channels(channel_id,cursor) VALUES ('11','100'),('12','100')");
 await store.set('ambient_enabled','true');
 await store.run('UPDATE ambient_state SET count=?,next_threshold=?,enabled_at=? WHERE id=1',[count,threshold,NOW-600_000]);
 return store;
}
async function quote(store:Store,id='22',text='我沒有很在意。',missing=0,status='posted') {
 const postId=`discord:${id}`;
 await store.run('INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES (?,?,?,?,?,?,?)',[postId,'33',text,`https://discord.com/channels/10/11/${id}`,'quote',NOW,status]);
 await store.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete,media_missing)
   VALUES (?,'10','11',?,'33','member',?,?,0,1,?)`,[postId,id,NOW,NOW,missing]);
 return postId;
}
function message(id='101',channel='11',extra:Partial<DiscordMessage>={}):DiscordMessage {
 return {id,channel_id:channel,author:{id:'33'},content:'我就隨便說說。',timestamp:new Date(NOW).toISOString(),edited_timestamp:null,type:0,...extra};
}
function chatClient(messages:DiscordMessage[]):DiscordClient {
 return new DiscordClient('test',{maxRequests:9,fetcher:(async(url:string)=> {
  const parsed=new URL(url);const channel=parsed.pathname.match(/\/channels\/([^/]+)\/messages/u)?.[1];
  const id=parsed.pathname.match(/\/messages\/([^/]+)$/u)?.[1];
  if(id) return Response.json(messages.find(item=>item.channel_id===channel&&item.id===id));
  const after=parsed.searchParams.get('after');const before=parsed.searchParams.get('before');
  return Response.json(messages.filter(item=>item.channel_id===channel&&(!after||BigInt(item.id)>BigInt(after))&&(!before||BigInt(item.id)<BigInt(before))).reverse().slice(0,100));
 }) as typeof fetch});
}

test('ambient is disabled on installation and receipts cannot count until both settings and channel are enabled',async t=>{
 const fresh=createTestStore();t.after(()=>fresh.db.close());
 assert.deepEqual(await fresh.one("SELECT value FROM settings WHERE key='ambient_enabled'"),{value:'false'});
 const installed=(await fresh.one<{count:number;next_threshold:number;enabled_at:number}>('SELECT count,next_threshold,enabled_at FROM ambient_state'))!;
 assert.equal(installed.count,0);assert.equal(installed.enabled_at,0);assert.ok(installed.next_threshold>=5&&installed.next_threshold<=15);
 const store=await setup(t);await quote(store);
 await store.set('ambient_enabled','false');
 assert.equal(await queueAmbientMessage(store,message(),NOW),false);
 await store.set('ambient_enabled','true');await store.run("UPDATE chat_channels SET enabled=0 WHERE channel_id='11'");
 assert.equal(await queueAmbientMessage(store,message(),NOW),false);
 assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:0});
 assert.equal(await store.one('SELECT * FROM ambient_messages'),null);
});

test('a fifth shared message triggers one plain quote job and draws a new inclusive 5–15 threshold',async t=>{
 const store=await setup(t);const postId=await quote(store);
 for(let index=0;index<4;index++) assert.equal(await queueAmbientMessage(store,message(String(101+index)),NOW),true);
 assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:4});assert.equal(await store.one('SELECT * FROM outbox'),null);
 await queueAmbientMessage(store,message('105','12'),NOW);
 const state=(await store.one<{count:number;next_threshold:number}>('SELECT count,next_threshold FROM ambient_state'))!;
 assert.equal(state.count,0);assert.ok(state.next_threshold>=5&&state.next_threshold<=15);
 const job=(await store.one<{id:string;kind:string;channel_id:string;payload:string}>('SELECT id,kind,channel_id,payload FROM outbox'))!;
 assert.deepEqual({...job,payload:JSON.parse(job.payload)},{id:'ambient:105',kind:'ambient',channel_id:'12',payload:{postId}});
 assert.equal(await store.one('SELECT * FROM draw_history'),null);
});

test('the maximum threshold waits for the fifteenth message and SQL random endpoints include both five and fifteen',async t=>{
 const store=await setup(t,15);await quote(store);
 for(let index=0;index<14;index++) await queueAmbientMessage(store,message(String(101+index)),NOW);
 assert.equal(await store.one('SELECT id FROM outbox'),null);
 store.db.sqlite.function('random',()=>10);
 await queueAmbientMessage(store,message('115'),NOW);
 assert.deepEqual(await store.one('SELECT count,next_threshold FROM ambient_state'),{count:0,next_threshold:15});
 store.db.sqlite.function('random',()=>0);
 await store.run('UPDATE ambient_state SET count=14');await queueAmbientMessage(store,message('116'),NOW);
 assert.deepEqual(await store.one('SELECT count,next_threshold FROM ambient_state'),{count:0,next_threshold:5});
});

test('concurrent channels share one counter and the same message cannot count again after restart or under a different channel',async t=>{
 const store=await setup(t,5,3);await quote(store);
 await Promise.all([queueAmbientMessage(new Store(store.db),message('101','11'),NOW),queueAmbientMessage(new Store(store.db),message('102','12'),NOW)]);
 assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:0});
 assert.equal((await store.all('SELECT * FROM outbox')).length,1);
 assert.equal(await queueAmbientMessage(new Store(store.db),message('102','11'),NOW),false);
 assert.equal((await store.all('SELECT * FROM ambient_messages')).length,2);
 assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:0});
});

test('only live new human messages count, including image-only replies but excluding commands, edits and automated messages',async t=>{
 const store=await setup(t);await quote(store);
 const rejected:Partial<DiscordMessage>[]=[
  {author:{id:'bot',bot:true}},{webhook_id:'hook'},{type:6},{edited_timestamp:new Date(NOW).toISOString()},
  {content:'/sig 抽籤'},{content:' !help'},{content:'／sig 抽籤'},{application_id:'app'},
  {interaction_metadata:{id:'interaction'}},{interaction:{id:'interaction'}},
  {timestamp:new Date(NOW-300001).toISOString()},{timestamp:'invalid'},{timestamp:new Date(NOW+60001).toISOString()},
 ];
 for(const [index,extra] of rejected.entries()) {
  assert.equal(ambientMessageStatement(message(String(200+index),'11',extra),NOW),null);
  assert.equal(await queueAmbientMessage(store,message(String(200+index),'11',extra),NOW),false);
 }
 await store.run('UPDATE ambient_state SET enabled_at=?',[NOW-60_000]);
 assert.equal(await queueAmbientMessage(store,message('250','11',{timestamp:new Date(NOW-120_000).toISOString()}),NOW),false);
 assert.equal(await queueAmbientMessage(store,message('251','11',{content:'',type:19,attachments:[{id:'image',filename:'one.gif',content_type:'image/gif'}]}),NOW),true);
 assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:1});
 assert.equal((await store.all('SELECT * FROM ambient_messages')).length,1);
 const columns=await store.all<{name:string}>('PRAGMA table_info(ambient_messages)');
 assert.deepEqual(columns.map(item=>item.name),['message_id','channel_id','at']);
});

test('an empty valid library still starts the next cycle without queuing an empty public message',async t=>{
 const store=await setup(t,5,4);await quote(store,'22','已撤下',0,'excluded');await quote(store,'23','圖片失效',1);
 await queueAmbientMessage(store,message(),NOW);
 const state=(await store.one<{count:number;next_threshold:number}>('SELECT count,next_threshold FROM ambient_state'))!;
 assert.equal(state.count,0);assert.ok(state.next_threshold>=5&&state.next_threshold<=15);
 assert.equal(await store.one('SELECT * FROM outbox'),null);
});

test('a failed queue write rolls back the receipt and counter so retry crosses the same threshold exactly once',async t=>{
 const store=await setup(t,5,4);await quote(store);
 store.db.sqlite.exec("CREATE TRIGGER reject_ambient BEFORE INSERT ON outbox WHEN NEW.kind='ambient' BEGIN SELECT RAISE(ABORT,'queue unavailable'); END;");
 await assert.rejects(queueAmbientMessage(store,message(),NOW),/queue unavailable/);
 assert.deepEqual(await store.one('SELECT count,next_threshold FROM ambient_state'),{count:4,next_threshold:5});
 assert.equal(await store.one('SELECT * FROM ambient_messages'),null);
 store.db.sqlite.exec('DROP TRIGGER reject_ambient');
 assert.equal(await queueAmbientMessage(store,message(),NOW),true);
 assert.equal(await queueAmbientMessage(store,message(),NOW),false);
 assert.equal((await store.all('SELECT * FROM outbox')).length,1);
});

test('ambient draws from every valid collected quote, including non-hall and retired quotes, without consuming slash draws',async t=>{
 const store=await setup(t);const normal=await quote(store,'22');const retired=await quote(store,'23');const imageOnly=await quote(store,'24','');
 await quote(store,'25','withdrawn',0,'excluded');await quote(store,'26','missing',1);
 await store.run(`INSERT INTO featured(post_id,week,votes,selected_at,active,retired) VALUES (?,'2026-10-12',9,?,0,1)`,[retired,NOW]);
 await store.run("INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,'44','one.gif','image/gif',3,0)",[imageOnly]);
 for(let cycle=0;cycle<60;cycle++) {await store.run('UPDATE ambient_state SET count=4,next_threshold=5');await queueAmbientMessage(store,message(String(300+cycle)),NOW);}
 const jobs=await store.all<{payload:string}>('SELECT payload FROM outbox');
 const ids=new Set(jobs.map(job=>JSON.parse(job.payload).postId));
 assert.equal(jobs.length,60);assert.deepEqual([...ids].sort(),[normal,retired,imageOnly].sort());
 assert.equal(await store.one('SELECT * FROM draw_history'),null);
 assert.equal(await store.one('SELECT * FROM draw_responses'),null);
 assert.equal(await store.one('SELECT * FROM archaeology'),null);
});

test('the same triggering message gets one automatic response when a mention or keyword bubble already applies',async t=>{
 for(const mention of [true,false]) {
  const store=await setup(t,5,4);const postId=await quote(store);
  await store.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,'2026-10-12',4,?)",[postId,NOW]);
  await store.run("INSERT INTO keywords(post_id,word,origin) VALUES (?,'經典','manual')",[postId]);
  const saved=message('101','11',mention?{content:'拜託回我 <@99>',mentions:[{id:'99',bot:true}]}:{content:'這句真的經典'});
  await pollChat(new Store(store.db,38),chatClient([saved]),{ambient_enabled:'true',bot_id:'99'},NOW,'11');
  const jobs=await store.all<{kind:string}>("SELECT kind FROM outbox WHERE kind IN ('ambient','mention','bubble')");
  assert.deepEqual(jobs,[{kind:mention?'mention':'bubble'}]);
  assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:0});
  assert.deepEqual(await store.one('SELECT message_id FROM ambient_messages'),{message_id:'101'});
 }
});

test('quote collection, XP, keyword replies and ambient receipts fit the chat budget while progress survives another poll',async t=>{
 const store=await setup(t,5,1);const postId=await quote(store);
 await store.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,'2026-10-12',4,?)",[postId,NOW]);
 await store.run("INSERT INTO keywords(post_id,word,origin) VALUES (?,'怕鬼','manual')",[postId]);
 const messages=[message('101','11',{content:'我真的很怕鬼'}),message('102','11',{content:'我真的很怕鬼'}),message('103','11',{content:'我真的很怕鬼'}),message('104','11',{content:'',attachments:[{id:'44',filename:'one.png',content_type:'image/png'}]})];
 for(let attempt=0;attempt<2;attempt++) {
  const bounded=new Store(store.db,38);const outer=await bounded.lock('task:chat:11',NOW+attempt);await bounded.settings();const client=chatClient(messages);
  await pollChat(bounded,client,{ambient_enabled:'true',quote_enabled:'true',bot_id:'99'},NOW+attempt,'11');
  assert.ok(bounded.queries<=38);assert.ok(client.requestsUsed<=9);await bounded.unlock('task:chat:11',outer!);
 }
 assert.deepEqual(await store.one("SELECT cursor,last_error FROM chat_channels WHERE channel_id='11'"),{cursor:'104',last_error:null});
 assert.equal((await store.all('SELECT * FROM ambient_messages')).length,4);
 assert.equal((await store.all("SELECT * FROM outbox WHERE kind='bubble'")).length,3);
 assert.equal((await store.all("SELECT * FROM outbox WHERE kind='ambient'")).length,1);
 assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:0});
});
