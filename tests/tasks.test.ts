import test from 'node:test';
import assert from 'node:assert/strict';
import {createTestStore} from './helpers/d1.ts';
import {runTask,maintenance} from '../src/tasks.ts';
import type {Env} from '../src/types.ts';

test('scheduled voting leaves an empty pool idle and releases its lease',async()=>{
 const s=createTestStore();
 const env:Env={DB:s.db,DISCORD_BOT_TOKEN:'test-only',DISCORD_GUILD_ID:'1',DISCORD_APPLICATION_ID:'2',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}};
 await runTask('votes',env,Date.parse('2026-09-22T00:00:00Z'));
 assert.equal(await s.one('SELECT id FROM vote_runs'),null);
 assert.deepEqual(await s.one('SELECT name,owner,until_ms FROM locks'),{name:'task:votes',owner:'',until_ms:0});
 s.db.close();
});

test('Discord 429 blocks subsequent scheduled REST work until the durable deadline',async()=>{
 const s=createTestStore();const now=Date.parse('2026-09-22T00:00:00Z');
 await s.run("INSERT INTO chat_channels(channel_id) VALUES ('1')");
 const env:Env={DB:s.db,DISCORD_BOT_TOKEN:'test-only',DISCORD_GUILD_ID:'1',DISCORD_APPLICATION_ID:'2',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}};
 const old=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>{calls++;return Response.json({retry_after:180},{status:429});};
 try {
  await runTask('chat',env,now,'1');
  assert.equal(calls,1);
  assert.equal((await s.settings()).discord_retry_at,String(now+180000));
  await runTask('chat',env,now+60000,'1');await runTask('outbox',env,now+60000);
  assert.equal(calls,1);
  await runTask('chat',env,now+180001,'1');assert.equal(calls,2);
  await s.deferDiscord(now);assert.equal((await s.settings()).discord_retry_at,String(now+360001));
 } finally {globalThis.fetch=old;s.db.close();}
});

async function pendingDrawAndQueuedWork(now:number) {
 const s=createTestStore();
 await s.set('admin_channel','60');
 await s.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES
  ('draw-source','example_author','等待回填的抽籤','https://example.org/@example_author/post/draw-source','post',?,'baseline'),
  ('normal-post','example_author','新文章照常上場','https://example.org/@example_author/post/normal-post','post',?,'pending')`,[now,now]);
 await s.run(`INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at,scan_before)
  VALUES ('100','draw-source','50',?,'901')`,[now-1000]);
 await s.enqueue('normal-notice','notice','60',{message:'普通通知照常送出'},now-2000);
 await s.enqueue('normal-post','post','60',{postId:'normal-post'},now-1000);
 const env:Env={DB:s.db,DISCORD_BOT_TOKEN:'test-only',DISCORD_GUILD_ID:'1',DISCORD_APPLICATION_ID:'2',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}};
 return {s,env};
}

function failingDrawHistory(status:403|429,now:number,scoped=false) {
 const requests:string[]=[];const sent:string[]=[];
 const fetcher:typeof fetch=async(input,init)=>{
  const url=new URL(String(input));const method=init?.method??'GET';
  requests.push(`${method} ${url.pathname}${url.search}`);
  if(method==='GET'&&url.pathname==='/api/v10/users/@me') return Response.json({id:'2',bot:true});
  if(method==='GET'&&url.pathname==='/api/v10/channels/50/messages') {
   assert.equal(url.searchParams.get('before'),'901');
   return Response.json(status===429?{retry_after:180}:{code:50013,message:'Missing Permissions'},
    {status,headers:scoped?{'X-RateLimit-Scope':'shared','X-RateLimit-Bucket':'history'}:undefined});
  }
  if(method==='POST'&&url.pathname==='/api/v10/channels/60/messages') {
   const payload=JSON.parse(String(init?.body)) as {content:string};sent.push(payload.content);
   return Response.json({id:String(1000+sent.length),channel_id:'60',author:{id:'2',bot:true},content:payload.content,
    timestamp:new Date(now).toISOString(),edited_timestamp:null});
  }
  throw new Error(`Unexpected Discord request: ${method} ${url.pathname}`);
 };
 return {fetcher,requests,sent};
}

test('draw history 403 retains its retry cursor while notices stay silent and ordinary posts still send',async()=>{
 const now=Date.parse('2026-09-22T00:00:00Z');const {s,env}=await pendingDrawAndQueuedWork(now);
 const mock=failingDrawHistory(403,now);const old=globalThis.fetch;globalThis.fetch=mock.fetcher;
 try {
  await runTask('outbox',env,now);
  assert.deepEqual(mock.sent,['新文章照常上場']);
  assert.deepEqual(await s.one(`SELECT post_id,status,scan_before,retry_at,message_id FROM draw_responses WHERE interaction_id='100'`),
   {post_id:'draw-source',status:'pending',scan_before:'901',retry_at:now+300000,message_id:null});
  assert.deepEqual(await s.all("SELECT id,status FROM outbox WHERE id IN ('normal-notice','normal-post') ORDER BY id"),
   [{id:'normal-notice',status:'suppressed'},{id:'normal-post',status:'sent'}]);
  assert.equal((await s.post('normal-post'))!.status,'posted');
  assert.deepEqual(await s.one("SELECT post_id,channel_id,kind FROM post_messages WHERE message_id='1001'"),
   {post_id:'normal-post',channel_id:'60',kind:'post'});
  assert.equal((await s.settings()).discord_retry_at,undefined);
  assert.equal((await s.all("SELECT * FROM outbox WHERE id LIKE 'notice:draw-recovery:%'")).length,1);
  assert.equal((await s.all("SELECT * FROM locks WHERE owner<>''")).length,0);
  await runTask('outbox',env,now+60000);
  assert.equal(mock.requests.filter(request=>request.startsWith('GET ')).length,2,'the pending draw must not read history again during its retry delay');
  assert.equal((await s.one<{status:string}>("SELECT status FROM draw_responses WHERE interaction_id='100'"))!.status,'pending');
 } finally {globalThis.fetch=old;s.db.close();}
});

test('draw history 429 pauses all delivery until global backoff expires without losing queued work',async()=>{
 const now=Date.parse('2026-09-22T00:00:00Z');const {s,env}=await pendingDrawAndQueuedWork(now);
 const mock=failingDrawHistory(429,now);const old=globalThis.fetch;globalThis.fetch=mock.fetcher;
 try {
  await runTask('outbox',env,now);
  assert.deepEqual(mock.sent,[]);
  assert.equal(mock.requests.length,2);
  assert.equal((await s.settings()).discord_retry_at,String(now+180000));
  assert.deepEqual(await s.one("SELECT status,scan_before,retry_at,message_id FROM draw_responses WHERE interaction_id='100'"),
   {status:'pending',scan_before:'901',retry_at:now+300000,message_id:null});
  assert.deepEqual(await s.all("SELECT id,status FROM outbox WHERE id IN ('normal-notice','normal-post') ORDER BY id"),
   [{id:'normal-notice',status:'suppressed'},{id:'normal-post',status:'pending'}]);
  await runTask('outbox',env,now+60000);
  assert.equal(mock.requests.length,2,'global backoff must prevent even recovery reads');
  assert.deepEqual(mock.sent,[]);
  await runTask('outbox',env,now+180001);
  assert.deepEqual(mock.sent,['新文章照常上場']);
  assert.equal(mock.requests.filter(request=>request.startsWith('GET ')).length,2,'normal delivery resumes before the draw recovery retry is due');
  assert.equal((await s.one<{status:string}>("SELECT status FROM draw_responses WHERE interaction_id='100'"))!.status,'pending');
  assert.equal((await s.all("SELECT * FROM locks WHERE owner<>''")).length,0);
 } finally {globalThis.fetch=old;s.db.close();}
});

test('limited draw-recovery history keeps its cursor and sends unrelated queued work on the same tick',async t=>{
 const now=Date.parse('2026-09-22T00:00:00Z');
 const {s,env}=await pendingDrawAndQueuedWork(now);t.after(()=>s.db.close());
 const mock=failingDrawHistory(429,now,true);
 t.mock.method(globalThis,'fetch',mock.fetcher);
 await runTask('outbox',env,now);
 assert.deepEqual(mock.sent,['新文章照常上場']);
 assert.equal((await s.settings()).discord_retry_at,undefined);
 assert.deepEqual(await s.one("SELECT status,scan_before,retry_at FROM draw_responses WHERE interaction_id='100'"),
  {status:'pending',scan_before:'901',retry_at:now+300000});
});

test('quote history skips one limited channel and keeps the stored deadline for independent chat polls',async t=>{
 const now=Date.parse('2026-11-27T00:00:00Z');
 const s=createTestStore();t.after(()=>s.db.close());
 const env:Env={DB:s.db,DISCORD_BOT_TOKEN:'test',DISCORD_GUILD_ID:'1',DISCORD_APPLICATION_ID:'2',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}};
 await s.set('quote_enabled','true');
 await s.run("INSERT INTO chat_channels(channel_id) VALUES ('11'),('22')");
 const seen:string[]=[];
 t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL)=>{
  const channel=new URL(String(url)).pathname.split('/')[4]!;
  seen.push(channel);
  if(channel==='11'&&seen.filter(id=>id==='11').length===1) return Response.json({retry_after:180,global:false},
   {status:429,headers:{'X-RateLimit-Scope':'user'}});
  return Response.json([]);
 });
 await runTask('quote_scan',env,now);
 assert.deepEqual(seen,['11','22']);
 const checkpoints=await s.all("SELECT channel_id,round_started_at,last_complete_at FROM quote_scan_channels ORDER BY channel_id");
 assert.deepEqual(checkpoints,[{channel_id:'11',round_started_at:now,last_complete_at:null},
  {channel_id:'22',round_started_at:null,last_complete_at:now}]);
 await runTask('chat',env,now+60000,'11');
 await runTask('chat',env,now+60000,'22');
 assert.deepEqual(seen,['11','22','22']);
 await runTask('chat',env,now+180001,'11');
 assert.deepEqual(seen,['11','22','22','11']);
});

test('a limited vote copy keeps its prior score while a different channel is counted on the same tick',async t=>{
 const now=Date.parse('2026-11-27T00:00:00Z'),s=createTestStore();t.after(()=>s.db.close());
 const env:Env={DB:s.db,DISCORD_BOT_TOKEN:'test',DISCORD_GUILD_ID:'1',DISCORD_APPLICATION_ID:'2',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}};
 for(const [channel,message] of [['11','101'],['22','102']] as const) {
  const post='discord:'+message;
  await s.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,week) VALUES (?,'1','test',?,'quote',?,'posted','2026-11-23')`,[post,'https://discord.com/channels/1/'+channel+'/'+message,now-1000]);
  await s.run("INSERT INTO post_messages VALUES(?,?,?,'draw',?)",[message,post,channel,now-1000]);
  await s.run('INSERT INTO scores(post_id,votes,synced_at) VALUES(?,7,?)',[post,now-1000]);
 }
 const seen:string[]=[];
 t.mock.method(globalThis,'fetch',async (url:RequestInfo|URL)=>{
  const channel=new URL(String(url)).pathname.split('/')[4]!;
  seen.push(channel);
  return channel==='11'?Response.json({retry_after:180,global:false},{status:429}):Response.json({id:'102',channel_id:channel,reactions:[]});
 });
 await runTask('votes',env,now);
 assert.deepEqual(seen,['11','22']);
 assert.deepEqual(await s.all('SELECT post_id,votes FROM scores ORDER BY post_id'),[{post_id:'discord:101',votes:7},{post_id:'discord:102',votes:0}]);
 assert.deepEqual(await s.one("SELECT retry_at,last_error FROM live_vote_messages WHERE message_id='101'"),{retry_at:now+180000,last_error:'Discord 429'});
});

test('idle collectors and outboxes do not write, even after an earlier active run',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 const now=Date.parse('2026-11-24T12:00:00Z');
 const env:Env={DB:s.db,DISCORD_BOT_TOKEN:'test',DISCORD_GUILD_ID:'1',DISCORD_APPLICATION_ID:'2',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}};
 await s.run("INSERT INTO locks VALUES('task:outbox','',0),('task:quote_collect','',0)");
 const before=s.db.sqlite.prepare('SELECT total_changes() n').get()!.n;
 for(const offset of [0,60000]) {
  await runTask('quote_collect',env,now+offset);await runTask('outbox',env,now+offset);
 }
 assert.equal(s.db.sqlite.prepare('SELECT total_changes() n').get()!.n,before);
 // The same slot becomes usable immediately when an actual job appears.
 await s.enqueue('old-source','manual','1',{},now);
 await runTask('outbox',env,now+60001);
 assert.equal((await s.one<{status:string}>("SELECT status FROM outbox WHERE id='old-source'"))!.status,'cancelled');
 assert.deepEqual(await s.one("SELECT owner,until_ms FROM locks WHERE name='task:outbox'"),{owner:'',until_ms:0});
});

test('the scheduled collector checks only candidates above the reaction threshold and respects retry time',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 const now=Date.parse('2026-11-26T00:00:00Z');
 const env:Env={DB:s.db,DISCORD_BOT_TOKEN:'test',DISCORD_GUILD_ID:'1',DISCORD_APPLICATION_ID:'2',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}};
 await s.set('maintenance_mode','true'); // Stop after acquiring the slot when a candidate becomes due.
 await s.run(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<5000)
  INSERT INTO quote_candidates(message_id,channel_id,original_at,discovered_at,observed_at,raw_count,fingerprint)
  SELECT 'quiet-'||n,'1',0,0,0,1,'[]' FROM ids`);
 await s.run(`INSERT INTO quote_candidates(message_id,channel_id,original_at,discovered_at,observed_at,raw_count,fingerprint,retry_at)
  VALUES('later','1',0,0,0,2,'[]',?)`,[now+60_000]);

 const prepare=s.db.prepare.bind(s.db);
 let guard='';
 s.db.prepare=sql=>{
  if(sql.includes('INSERT INTO locks'))guard=sql;
  return prepare(sql);
 };
 await runTask('quote_collect',env,now);
 assert.equal(await s.one("SELECT owner FROM locks WHERE name='task:quote_collect'"),null);
 assert.ok(guard,'the scheduler must probe for eligible work before reading settings');
 for(const analyzed of [false,true]){
  if(analyzed)s.db.sqlite.exec('ANALYZE');
  const plan=s.db.sqlite.prepare('EXPLAIN QUERY PLAN '+guard).all();
  assert.match(plan.map(row=>row.detail).join('\n'),/USING (?:COVERING )?INDEX quote_candidates_ready\b/u);
 }
 await runTask('quote_collect',env,now+60_000);
 assert.deepEqual(await s.one("SELECT owner,until_ms FROM locks WHERE name='task:quote_collect'"),{owner:'',until_ms:0});
});

test('reusable slots fence stale owners and reacquire by updating the same row', async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 const oldOwner=await s.lock('task:votes',1000,100);assert.ok(oldOwner);
 assert.equal(await s.lock('task:votes',1099),null);
 const newOwner=await s.lock('task:votes',1100,100);assert.ok(newOwner);
 await s.releaseTaskSlot('task:votes',oldOwner);
 assert.deepEqual(await s.one('SELECT owner,until_ms FROM locks'),{owner:newOwner,until_ms:1200});
 await s.releaseTaskSlot('task:votes',newOwner);
 const third=await s.lock('task:votes',1101,100);assert.ok(third);
 assert.equal((await s.all('SELECT name FROM locks')).length,1);
});

test('maintenance removes old scan children before parents while retaining totals, awards and selections',async()=>{
 const s=createTestStore();const now=Date.parse('2026-09-22T00:00:00Z');const old=now-9*86400000;
 await s.run("INSERT INTO posts(id,author,text,url,kind,first_seen) VALUES ('p','a','x','https://example.com','post',?)",[old]);
 await s.run("INSERT INTO vote_runs(id,week,kind,status,created_at) VALUES ('r','2026-09-07','close','complete',?)",[old]);
 await s.run("INSERT INTO vote_tasks(run_id,post_id,message_id,updated_at,done,votes) VALUES ('r','p','message-p',?,1,1)",[old]);
 await s.run("INSERT INTO vote_seen(run_id,post_id,message_id,emoji,user_id) VALUES ('r','p','message-p','unicode:❤️','1')");
 await s.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('p','2026-09-07',1,?)",[old]);
 await s.run("INSERT INTO xp_events(id,user_id,kind,day,at,xp) VALUES ('c','1','chat','2026-09-07',?,5)",[old]);
 await s.run("INSERT INTO xp_events(id,user_id,kind,day,post_id,at,xp) VALUES ('v','1','vote','2026-09-07','p',?,10)",[old]);
 await maintenance(s,now);
 assert.equal((await s.all('SELECT * FROM vote_runs')).length,0);
 assert.equal((await s.all('SELECT * FROM vote_seen')).length,0);
 assert.equal((await s.one<{xp:number}>('SELECT xp FROM members'))!.xp,15);
 assert.equal((await s.all("SELECT * FROM xp_events WHERE kind='vote'")).length,1);
 assert.equal((await s.featured()).length,1);s.db.close();
});
