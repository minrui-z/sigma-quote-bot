import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

test('copy-vote migration preserves existing votes, winners and XP while retiring incomplete old scans',t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const dir=fileURLToPath(new URL('../migrations/',import.meta.url));
 for(const file of readdirSync(dir).filter(n=>n.endsWith('.sql')&&n<'0006').sort())db.exec(readFileSync(`${dir}/${file}`,'utf8'));
 db.exec(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,message_id,channel_id,delivered_at,week)
 VALUES('p','example_author','text','https://example.com','post',1789350000000,'posted','m','c',1789350000000,'2026-09-14');
 INSERT INTO vote_runs(id,week,kind,status,created_at) VALUES('closed','2026-09-14','close','complete',1789350000000),('unfinished','2026-09-21','live','pending',1789920000000);
 INSERT INTO vote_tasks(run_id,post_id,done,votes,updated_at) VALUES('closed','p',1,1,1789350000000),('unfinished','p',0,NULL,1789920000000);
 INSERT INTO vote_seen VALUES('closed','p','❤️','u');
 INSERT INTO scores VALUES('p',1,1789350000000);
 INSERT INTO featured(post_id,week,votes,selected_at,notification_queued) VALUES('p','2026-09-14',1,1789350000000,1);
 INSERT INTO xp_events(id,user_id,kind,post_id,day,at,xp) VALUES('vote:u:p','u','vote','p','2026-09-14',1789350000000,10);`);
 db.exec(readFileSync(`${dir}/0006_copy_votes.sql`,'utf8'));
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
 const row=(sql:string)=>({...db.prepare(sql).get()});
 assert.deepEqual(row('SELECT message_id,post_id,kind FROM post_messages'),{message_id:'m',post_id:'p',kind:'post'});
 assert.deepEqual(row("SELECT status FROM vote_runs WHERE id='unfinished'"),{status:'superseded'});
 assert.deepEqual(row('SELECT message_id,post_id,user_id FROM vote_seen'),{message_id:'m',post_id:'p',user_id:'u'});
 assert.deepEqual(row('SELECT votes,notification_queued FROM weekly_winners'),{votes:1,notification_queued:1});
 assert.deepEqual(row('SELECT votes FROM scores'),{votes:1});
 assert.deepEqual(row('SELECT xp FROM members'),{xp:10});
});

test('first public copy fixes the Taiwan week and later original delivery keeps it',t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const dir=fileURLToPath(new URL('../migrations/',import.meta.url));
 for(const file of readdirSync(dir).filter(n=>n.endsWith('.sql')).sort())db.exec(readFileSync(`${dir}/${file}`,'utf8'));
 const sunday=Date.parse('2026-09-20T23:59:00+08:00'),monday=sunday+120000;
 db.prepare("INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES('p','example_author','text','https://example.com','post',?,'imported')").run(sunday);
 db.prepare("INSERT INTO post_messages VALUES('draw','p','c','draw',?)").run(sunday);
 db.prepare("INSERT INTO post_messages VALUES('original','p','c','post',?)").run(monday);
 db.prepare("UPDATE posts SET message_id='original',channel_id='c',delivered_at=COALESCE(delivered_at,?),week=COALESCE(week,'2026-09-21') WHERE id='p'").run(monday);
 assert.deepEqual({...db.prepare('SELECT week,delivered_at FROM posts').get()},{week:'2026-09-14',delivered_at:sunday});
 assert.deepEqual({...db.prepare("SELECT sent_at FROM post_messages WHERE message_id='original'").get()},{sent_at:monday});
});
