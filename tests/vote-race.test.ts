import test from 'node:test';
import assert from 'node:assert/strict';
import {createTestStore} from './helpers/d1.ts';
import {createVoteRuns,scanVotes,finishVoteRun} from '../src/voting.ts';
import type {DiscordClient} from '../src/discord/client.ts';

test('withdrawal while a reaction request is in flight cannot restore candidacy or issue XP',async()=>{
 const s=createTestStore();const now=Date.parse('2026-09-21T00:00:00Z');
 await s.run("INSERT INTO posts(id,author,text,url,kind,first_seen,status,message_id,channel_id,week) VALUES ('p','a','x','https://example.com','post',?,'posted','100','1','2026-09-14')",[now-86400000]);
 await createVoteRuns(s,now);
 const d={
  async getMessage(){return {reactions:[{emoji:{name:'❤️',id:null},count:1}]};},
  async getReactionUsers(){
   await s.batch([
    ["UPDATE posts SET status='excluded' WHERE id='p'",[]],
    ["UPDATE vote_tasks SET done=1,votes=0 WHERE post_id='p'",[]],
   ]);
   return [{id:'7',bot:false}];
  },
 } as unknown as DiscordClient;
 await scanVotes(s,d,now);await finishVoteRun(s,now);
 assert.equal((await s.featured()).length,0);
 assert.equal((await s.all("SELECT * FROM xp_events WHERE post_id='p'")).length,0);
 s.db.close();
});
