import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestStore } from './helpers/d1.ts';
import { createVoteRuns, scanVotes, finishVoteRun } from '../src/voting.ts';
import type { DiscordClient } from '../src/discord/client.ts';

test('weekly settlement rechecks recovered copies inside the same transaction as the winner', async t => {
  const s=createTestStore();
  t.after(()=>s.db.close());
  const monday=Date.parse('2026-11-23T00:00:00+08:00');
  const sunday=monday-10000;
  for(const post of ['A','B']) {
    await s.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status)
      VALUES (?,'a','text',?,'post',?,'posted')`,[post,'https://example.org/'+post,sunday]);
    await s.run("INSERT INTO post_messages VALUES (?,?,'channel','post',?)",[post,post,sunday]);
  }
  await createVoteRuns(s,monday);
  await s.run(`UPDATE vote_tasks SET done=1,votes=CASE post_id WHEN 'A' THEN 2 ELSE 1 END
    WHERE run_id IN (SELECT id FROM vote_runs WHERE kind='close')`);
  const batch=s.batch.bind(s);
  let recovered=false;
  s.batch=async statements=>{
    if(!recovered && statements.some(([sql])=>sql.includes('INSERT OR IGNORE INTO weekly_results'))) {
      // A different worker finishes reconciling a Sunday draw between the
      // preliminary readiness read and the attempted settlement transaction.
      await s.run("INSERT INTO post_messages VALUES ('late-copy','B','channel','draw',?)",[sunday+1]);
      recovered=true;
    }
    return batch(statements);
  };
  await finishVoteRun(s,monday+1);
  assert.ok(recovered);
  assert.deepEqual(await s.one("SELECT status FROM vote_runs WHERE kind='close'"),{status:'pending'});
  assert.equal(await s.one('SELECT * FROM weekly_results'),null);
  assert.equal(await s.one('SELECT * FROM weekly_winners'),null);
  assert.equal(await s.one('SELECT * FROM featured'),null);

  await createVoteRuns(s,monday+2);
  const discord={
    async getMessage(_channel:string,id:string) {return {reactions:id==='late-copy'?[{emoji:{name:'⭐'},count:2}]:[]};},
    async getReactionUsers(){return [{id:'11'},{id:'12'}];},
  } as unknown as DiscordClient;
  await scanVotes(s,discord,monday+3);
  await finishVoteRun(s,monday+4);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM weekly_winners'),[{post_id:'B',votes:3}]);
  assert.deepEqual(await s.all('SELECT post_id FROM featured'),[{post_id:'B'}]);
});
