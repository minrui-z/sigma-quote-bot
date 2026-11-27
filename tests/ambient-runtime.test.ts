import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.ts';
import { ambientMessageStatement, queueAmbientMessage } from '../src/ambient.ts';
import { createTestStore } from './helpers/d1.ts';

test('native workerd D1 serializes simultaneous channel receipts into one ambient cycle and quote intent',async t=>{
 const fixture=createTestStore();t.after(()=>fixture.db.close());
 const {Miniflare,convertV4MiniflareOptions}=await import('miniflare');
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("ambient database test");}};',compatibilityDate:'2026-09-21',cf:false,d1Databases:['DB']}));
 t.after(()=>mf.dispose());
 const db=await mf.getD1Database('DB');
 const schema=await fixture.all<{sql:string}>(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
   ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name`);
 await db.batch(schema.map(row=>db.prepare(row.sql)));
 const store=new Store(db as unknown as D1Database,1000);
 const now=Date.parse('2026-10-19T08:00:00Z');
 await store.batch([
  ["INSERT INTO settings(key,value) VALUES ('ambient_enabled','true')",[]],
  ['INSERT INTO ambient_state(id,count,next_threshold,enabled_at) VALUES (1,3,5,?)',[now-1000]],
  ["INSERT INTO chat_channels(channel_id) VALUES ('11'),('12')",[]],
  ["INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES ('discord:22','33','我就看看。','https://discord.com/channels/10/11/22','quote',?,'posted')",[now]],
  [`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES ('discord:22','10','11','22','33','member',?,?,0,1)`,[now,now]],
 ]);
 const message=(id:string,channel:string)=>({id,channel_id:channel,author:{id:'33'},content:'普通發言',timestamp:new Date(now).toISOString(),edited_timestamp:null});
 await Promise.all([
  queueAmbientMessage(new Store(db as unknown as D1Database),message('101','11'),now),
  queueAmbientMessage(new Store(db as unknown as D1Database),message('102','12'),now),
 ]);
 assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:0});
 const jobs=await store.all<{kind:string;payload:string}>('SELECT kind,payload FROM outbox');
 assert.deepEqual(jobs.map(job=>({...job,payload:JSON.parse(job.payload)})),[{kind:'ambient',payload:{postId:'discord:22'}}]);
 assert.equal((await store.all('SELECT message_id FROM ambient_messages')).length,2);
 assert.equal(await queueAmbientMessage(new Store(db as unknown as D1Database),message('101','12'),now),false);
 assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:0});

 await t.test('below-threshold receipts do not scan historical quotes or delivery jobs',async t=>{
  const receiptReads=async(id:string)=>{
   const [sql,args]=ambientMessageStatement(message(id,'11'),now)!;
   return (await store.run(sql,args)).meta.rows_read;
  };
  const smallLibraryReads=await receiptReads('103');
  await store.batch([
   [`WITH RECURSIVE ids(i) AS (VALUES(1000) UNION ALL SELECT i+1 FROM ids WHERE i<1299)
     INSERT INTO posts(id,author,text,url,kind,first_seen,status)
     SELECT 'discord:'||i,'33','歷史金句','https://discord.com/channels/10/11/'||i,'quote',?,'posted' FROM ids`,[now]],
   [`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
     SELECT id,'10','11',substr(id,9),'33','member',?,?,0,1 FROM posts WHERE id<>'discord:22'`,[now,now]],
   [`INSERT INTO outbox(id,kind,channel_id,payload,created_at,next_at,status)
     SELECT 'bubble:'||message_id,'bubble','11',json_object('replyTo',message_id),?,?,'sent' FROM quote_sources`,[now,now]],
  ]);
  const largeLibraryReads=await receiptReads('104');
  t.diagnostic(`rows read per receipt before and after adding 300 quotes and deliveries: ${smallLibraryReads}, ${largeLibraryReads}`);
  assert.ok(largeLibraryReads<=smallLibraryReads+4,`below threshold: ${smallLibraryReads} vs ${largeLibraryReads} rows`);
  assert.deepEqual(await store.one('SELECT count FROM ambient_state'),{count:2});
 });
});
