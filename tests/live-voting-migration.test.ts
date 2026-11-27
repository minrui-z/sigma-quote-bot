import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { Store } from '../src/store.ts';
import { weekKey } from '../src/domain/time.ts';
import { createVoteRuns, scanVotes, finishVoteRun } from '../src/voting.ts';
import type { DiscordClient } from '../src/discord/client.ts';
import { createTestDb } from './helpers/d1.ts';

test('the live-voting migration resumes a partial burst page, preserving XP, prior scores, and the membership of the running round', async t => {
  const db = createTestDb(22);
  t.after(() => db.close());
  const s = new Store(db, 1000);
  const now = Date.parse('2026-11-24T08:00:00Z');
  const week = weekKey(now);
  const id = 'live:v2:' + week + ':' + Math.floor(now / 60000);
  const partial = JSON.stringify({ emojis: [{ emoji: '⭐', key: 'unicode:⭐', burst: true }], index: 0, type: 1 });
  await s.batch([
    [`INSERT INTO posts(id,author,text,url,kind,first_seen,status,week) VALUES
    ('discord:101','30','a','https://example.org/101','quote',?,'posted',?),
    ('discord:104','30','b','https://example.org/104','quote',?,'excluded',?)`, [now,week,now,week]],
    [`INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES
      ('101','discord:101','50','source',?),('102','discord:101','50','draw',?),
      ('103','discord:101','50','draw',?),('104','discord:104','50','source',?)`, [now-10,now-10,now+10,now-10]],
    ["INSERT INTO vote_runs(id,week,kind,status,created_at) VALUES (?,?,'live','pending',?)", [id,week,now]],
    [`INSERT INTO vote_tasks(run_id,post_id,message_id,state,done,votes,updated_at) VALUES
      (?,'discord:101','101','{}',1,2,?),(?,'discord:101','102',?,0,NULL,?),
      (?,'discord:104','104','{}',1,0,?)`, [id,now,id,partial,now,id,now]],
    [`INSERT INTO vote_seen(run_id,message_id,post_id,emoji,user_id) VALUES
      (?,'101','discord:101','unicode:⭐','11'),(?,'101','discord:101','unicode:⭐','12'),
      (?,'102','discord:101','unicode:⭐','11')`, [id,id,id]],
    [`INSERT INTO xp_events(id,user_id,kind,post_id,day,at,xp) VALUES
      ('vote:11:discord:101','11','vote','discord:101','2026-11-24',?,10),
      ('vote:12:discord:101','12','vote','discord:101','2026-11-24',?,0)`, [now,now]],
    ["INSERT INTO scores VALUES ('discord:101',9,?)", [now-1000]],
    ["INSERT INTO vote_runs(id,week,kind,status,created_at,completed_at) VALUES ('close:v2:2026-11-16','2026-11-16','close','complete',?,?)", [now-4000,now-1000]],
    ["INSERT INTO weekly_results(week,settled_at,run_id) VALUES ('2026-11-16',?,'close:v2:2026-11-16')", [now-1000]],
  ]);
  const xpBefore = await s.all('SELECT * FROM xp_events ORDER BY id');
  const totalBefore = await s.all('SELECT * FROM members ORDER BY user_id');
  db.sqlite.exec(readFileSync(new URL('../migrations/0023_live_vote_sync.sql',import.meta.url),'utf8'));
  assert.deepEqual(await s.all('PRAGMA foreign_key_check'), []);
  assert.deepEqual(await s.all("SELECT id,status FROM vote_runs WHERE kind='live' ORDER BY id"), [
    {id,status:'superseded'}, {id:id.replace('live:v2:','live:v3:'),status:'pending'},
  ]);
  assert.deepEqual(await s.one("SELECT status FROM vote_runs WHERE kind='close'"),{status:'complete'});
  assert.deepEqual(await s.one('SELECT * FROM weekly_results'),
    {week:'2026-11-16',settled_at:now-1000,run_id:'close:v2:2026-11-16'});
  assert.deepEqual(await s.all('SELECT message_id,completed_cycle,enrolled_after,scan_cycle FROM live_vote_messages ORDER BY message_id'), [
    {message_id:'101',completed_cycle:now,enrolled_after:0,scan_cycle:0},
    {message_id:'102',completed_cycle:0,enrolled_after:0,scan_cycle:now},
    {message_id:'103',completed_cycle:now,enrolled_after:now,scan_cycle:0},
  ]);
  assert.deepEqual(await s.all('SELECT message_id,cycle,emoji,user_id FROM live_vote_seen'), [
    {message_id:'102',cycle:now,emoji:'unicode:⭐',user_id:'11'},
  ]);
  assert.deepEqual(await s.all('SELECT * FROM xp_events ORDER BY id'), xpBefore);
  assert.deepEqual(await s.all('SELECT * FROM members ORDER BY user_id'), totalBefore);
  assert.deepEqual(await s.one('SELECT votes FROM scores'), { votes: 9 });

  // The assertions above inspect the 0023 cutover. Resume using the schema
  // that would be installed alongside the current Worker in production.
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith('.sql') && parseInt(name, 10) > 23).sort()) {
    db.sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  const reads: string[] = [];
  const discord = {
    async getMessage(_channel:string, message:string) { reads.push('message:' + message); return { reactions: [] }; },
    async getReactionUsers(_channel:string, message:string, _emoji:string, type:number) {
      reads.push('users:' + message + ':' + type);
      return [{ id: '11' }, { id: '13' }];
    },
  } as unknown as DiscordClient;
  for (let i = 0; i < 8; i++) {
    await createVoteRuns(s,now+1000+i);
    await scanVotes(s,discord,now+1000+i);
    await finishVoteRun(s,now+1000+i);
    if ((await s.one<{votes:number}>('SELECT votes FROM scores'))!.votes === 4) break;
  }
  assert.deepEqual(reads,['users:102:1']);
  assert.deepEqual(await s.one('SELECT votes FROM scores'),{votes:4});
  assert.deepEqual(await s.all('SELECT user_id,xp FROM xp_events ORDER BY user_id'),
    [{user_id:'11',xp:10},{user_id:'12',xp:0},{user_id:'13',xp:10}]);
  await createVoteRuns(s,now+60_000);
  for (let i = 0; i < 5; i++) {
    await scanVotes(s,discord,now+60_000+i);
    await finishVoteRun(s,now+60_000+i);
  }
  assert.deepEqual(reads.filter(read=>read.startsWith('message:')).sort(),['message:101','message:102','message:103']);
  assert.deepEqual(await s.one('SELECT votes FROM scores'),{votes:0});
});
