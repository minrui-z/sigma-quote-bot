import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createTestStore } from './helpers/d1.ts';
import { DRAW_POOL_SELECT } from '../src/interactions.ts';

test('hall cap retires oldest without exclusion and every collected quote stays drawable', async t => {
 const s=createTestStore();t.after(()=>s.db.close());
 for(let i=0;i<26;i++) {
  const id=`p${String(i).padStart(2,'0')}`;
  await s.run("INSERT INTO posts(id,author,text,url,kind,first_seen) VALUES (?,'example_author',?,?, 'post',?)",[id,id,`https://example.com/${id}`,i*1000]);
  await s.run("INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete) VALUES (?,'1','2',?,'3','member',0,0,1,1)",[id,`source-${id}`]);
  await s.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,'2026-09-28',1,?)",[id,i]);
 }
 assert.equal((await s.all('SELECT * FROM featured WHERE active=1')).length,20);
 assert.deepEqual(await s.one("SELECT active,retired FROM featured WHERE post_id='p00'"),{active:0,retired:1});
 await s.run("UPDATE posts SET first_seen=999999 WHERE id='p00'");
 const pool=await s.all<{id:string}>(DRAW_POOL_SELECT);
 assert.equal(pool.length,26);assert.ok(pool.some(p=>p.id==='p00'));
 assert.ok(pool.some(p=>p.id==='p01'));
 await s.run("UPDATE posts SET status='excluded' WHERE id='p00'");
 assert.ok(!(await s.all<{id:string}>(DRAW_POOL_SELECT)).some(p=>p.id==='p00'));
 assert.equal((await s.all('SELECT * FROM posts')).length,26);
});

test('migration retains only existing weekly champions and never revives withdrawals', t => {
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 for(const file of readdirSync('migrations').filter(f=>f.endsWith('.sql')&&!f.startsWith('0009')).sort()) db.exec(readFileSync(`migrations/${file}`,'utf8'));
 db.exec(`INSERT INTO posts(id,author,text,url,kind,first_seen) VALUES ('winner','example_author','a','https://a','post',0),('liked','example_author','b','https://b','post',0),('withdrawn','example_author','c','https://c','post',0);
 INSERT INTO featured(post_id,week,votes,selected_at,active) VALUES ('winner','2026-09-21',9,0,1),('liked','2026-09-21',1,0,1),('withdrawn','2026-09-21',10,0,0);
 INSERT INTO weekly_winners(week,post_id,votes,selected_at) VALUES ('2026-09-21','winner',9,0),('2026-09-14','withdrawn',10,0);`);
 db.exec(readFileSync('migrations/0009_bounded_hall.sql','utf8'));
 assert.deepEqual(db.prepare('SELECT post_id,active,retired FROM featured ORDER BY post_id').all().map(r=>({...r})),[{post_id:'liked',active:0,retired:1},{post_id:'winner',active:1,retired:0},{post_id:'withdrawn',active:0,retired:0}]);
});
