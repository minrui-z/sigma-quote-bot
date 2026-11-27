import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createTestStore } from './helpers/d1.ts';
import { createVoteRuns, finishVoteRun, scanVotes } from '../src/voting.ts';
import { DiscordError, type DiscordClient, type DiscordMessage, type DiscordUser } from '../src/discord/client.ts';
import { Store } from '../src/store.ts';
import { weekKey } from '../src/domain/time.ts';

const SUNDAY = Date.parse('2026-09-20T15:00:00Z');
const MONDAY = Date.parse('2026-09-20T16:05:00Z');
const TUESDAY = Date.parse('2026-09-22T01:00:00Z');
type TestStore = ReturnType<typeof createTestStore>;
function store(t: TestContext): TestStore { const s = createTestStore(); t.after(() => s.db.close()); return s; }
async function post(s: TestStore, id: string, at = TUESDAY, status = 'imported') {
  await s.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES (?,'example_author',?,?,'post',?,?)`,
    [id, `貼文 ${id}`, `https://example.org/@example_author/post/${id}`, at, status]);
}
async function copy(s: TestStore, postId: string, messageId: string, at = TUESDAY, kind = 'draw') {
  await s.run('INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES (?,?,\'channel\',?,?)', [messageId, postId, kind, at]);
}
function message(id: string, count = 0): DiscordMessage {
  return { id, channel_id: 'channel', author: { id: 'bot', bot: true }, content: '', edited_timestamp: null,
    timestamp: new Date(TUESDAY).toISOString(), reactions: count ? [{ emoji: { name: '⭐', id: null }, count }] : [] };
}
function voting(counts: Record<string, number>): DiscordClient {
  return {
    async getMessage(_channel: string, id: string) { return message(id, counts[id] ?? 0); },
    async getReactionUsers(_channel: string, id: string) { return Array.from({ length: counts[id] ?? 0 }, (_, index) => ({ id: `user-${index}` })); },
  } as unknown as DiscordClient;
}

test('a zero-reaction copy completes in one task update, and a failed first page retains the original emoji list', async t => {
  const s = store(t);
  await post(s, 'A'); await copy(s, 'A', 'a-quiet'); await copy(s, 'A', 'b-retry');
  await createVoteRuns(s, TUESDAY);
  s.db.sqlite.exec(`CREATE TEMP TABLE writes(id TEXT);
    CREATE TEMP TRIGGER track_vote_task_update AFTER UPDATE ON live_vote_messages
    BEGIN INSERT INTO writes VALUES(NEW.message_id); END;`);
  const d = voting({ 'b-retry': 1 });
  let reads = 0;
  const getMessage = d.getMessage.bind(d);
  d.getMessage = async (channel, id) => { reads++; return getMessage(channel, id); };
  const getUsers = d.getReactionUsers.bind(d);
  d.getReactionUsers = async () => { throw new DiscordError('retry', 503); };
  await assert.rejects(scanVotes(s, d, TUESDAY), /retry/);
  assert.deepEqual(await s.one("SELECT COUNT(*) n FROM writes WHERE id='a-quiet'"), { n: 1 });
  assert.deepEqual(await s.one("SELECT COUNT(*) n FROM writes WHERE id='b-retry'"), { n: 1 });
  d.getReactionUsers = getUsers;
  await scanVotes(s, d, TUESDAY + 60000);
  assert.equal(reads, 2, 'resuming the failed page should not refetch either Discord message');
  assert.deepEqual(await s.one("SELECT completed_cycle>0 AS done,votes FROM live_vote_messages WHERE message_id='b-retry'"), { done: 1, votes: 1 });
});
async function drain(s: TestStore, d: DiscordClient, now: number) {
  for (let i = 0; i < 30; i++) {
    await scanVotes(s, d, now + i);
    await finishVoteRun(s, now + i);
    if (!(await s.one("SELECT id FROM vote_runs WHERE status='pending'"))) return;
  }
  assert.fail('vote snapshot did not complete');
}

test('weekly close seeks past settled, excluded and unmapped weeks to the first eligible gap',async t=>{
  const s=store(t);
  for(const [id,week] of [['settled','2026-07-06'],['excluded','2026-07-20'],['unmapped','2026-08-03'],['first','2026-08-17'],['later','2026-08-31']] as const){
    await post(s,id,TUESDAY,id==='excluded'?'excluded':'imported');
    if(id!=='unmapped')await copy(s,id,id,Date.parse(week+'T03:00:00Z'));
    await s.run('UPDATE posts SET week=? WHERE id=?',[week,id]);
  }
  await s.run("INSERT INTO weekly_results(week,settled_at,run_id) VALUES ('2026-07-06',?,'previous')",[SUNDAY]);
  await createVoteRuns(s,TUESDAY);
  assert.deepEqual(await s.all("SELECT week FROM vote_runs WHERE kind='close'"),[{week:'2026-08-17'}]);
});

test('copies add votes independently, normal/burst union per copy, and one post earns XP only once', async t => {
  const s = store(t);
  await post(s, 'A');
  await copy(s, 'A', 'a-original', TUESDAY, 'post');
  await copy(s, 'A', 'b-draw');
  await createVoteRuns(s, TUESDAY);
  const pages: string[] = [];
  const d = {
    async getMessage(_channel: string, id: string) {
      return { ...message(id), reactions: [{ emoji: { id: '99', name: id === 'a-original' ? 'old_name' : 'renamed' },
        count: 3, count_details: { normal: 2, burst: id === 'a-original' ? 1 : 0 } }] };
    },
    async getReactionUsers(_channel: string, id: string, emoji: string, type: number): Promise<DiscordUser[]> {
      pages.push(emoji);
      return id === 'a-original' && type === 0 ? [{ id: 'one' }, { id: 'two' }, { id: 'robot', bot: true }] : [{ id: 'one' }];
    },
  } as unknown as DiscordClient;
  await scanVotes(s, d, TUESDAY);
  assert.equal(await s.one('SELECT * FROM scores'), null, 'one incomplete copy must hold publication');
  await scanVotes(s, d, TUESDAY + 1);
  assert.deepEqual(await s.one('SELECT post_id,votes FROM scores'), { post_id: 'A', votes: 3 });
  assert.equal(await s.one('SELECT post_id FROM featured'), null);
  assert.equal((await s.one<{ status: string }>('SELECT status FROM vote_runs'))!.status, 'pending', 'scores publish before whole run finalization without hall induction');
  assert.deepEqual(pages, ['old_name:99','old_name:99','renamed:99']);
  assert.deepEqual(await s.all('SELECT user_id,xp FROM members ORDER BY user_id'), [{ user_id: 'one', xp: 10 }, { user_id: 'two', xp: 10 }]);
  assert.equal((await s.all('SELECT * FROM xp_events')).length, 2);
  assert.deepEqual(await s.one('SELECT status,week,delivered_at,message_id FROM posts'),
    { status: 'imported', week: weekKey(TUESDAY), delivered_at: TUESDAY, message_id: null });
  await finishVoteRun(s, TUESDAY + 2);
});

test('a failed copy preserves its post total while another complete post can publish votes', async t => {
  const s = store(t);
  for (const id of ['A', 'B']) await post(s, id);
  await copy(s, 'A', 'a-one'); await copy(s, 'A', 'b-broken'); await copy(s, 'B', 'c-independent');
  await s.run("INSERT INTO scores VALUES ('A',7,?)", [TUESDAY - 1000]);
  await s.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('A',?,7,?)", [weekKey(TUESDAY), TUESDAY - 1000]);
  await createVoteRuns(s, TUESDAY);
  let fail = true;
  const d = voting({ 'a-one': 1, 'b-broken': 2, 'c-independent': 1 });
  const originalGet = d.getMessage.bind(d);
  d.getMessage = async (channel, id) => { if (id === 'b-broken' && fail) throw new DiscordError('missing access', 403); return originalGet(channel, id); };
  await assert.rejects(scanVotes(s, d, TUESDAY + 1), /missing access/);
  assert.equal((await s.one<{ votes: number }>("SELECT votes FROM scores WHERE post_id='A'"))!.votes, 7);
  await scanVotes(s, d, TUESDAY + 2); // the failed copy is in backoff, so B can publish
  assert.equal((await s.one<{ votes: number }>("SELECT votes FROM scores WHERE post_id='B'"))!.votes, 1);
  assert.equal(await s.one("SELECT * FROM featured WHERE post_id='B'"), null);
  await finishVoteRun(s, TUESDAY + 3);
  assert.equal((await s.one<{ status: string }>('SELECT status FROM vote_runs'))!.status, 'pending');
  fail = false;
  await drain(s, d, TUESDAY + 61_000);
  assert.equal((await s.one<{ votes: number }>("SELECT votes FROM scores WHERE post_id='A'"))!.votes, 3);
});

test('removing every reaction updates rarity votes to zero but retains the historic feature and XP', async t => {
  const s = store(t);
  await post(s, 'A'); await copy(s, 'A', 'copy');
  await s.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('A',?,2,?)", [weekKey(SUNDAY), SUNDAY]);
  await createVoteRuns(s, TUESDAY); await drain(s, voting({ copy: 2 }), TUESDAY);
  const inducted = await s.one('SELECT selected_at,week FROM featured');
  await createVoteRuns(s, TUESDAY + 60000); await drain(s, voting({}), TUESDAY + 60000);
  assert.deepEqual(await s.one('SELECT votes FROM scores'), { votes: 0 });
  assert.deepEqual(await s.one('SELECT votes,active FROM featured'), { votes: 0, active: 1 });
  assert.deepEqual(await s.one('SELECT selected_at,week FROM featured'), inducted);
  assert.equal((await s.all('SELECT * FROM xp_events')).length, 2);
  await createVoteRuns(s, TUESDAY + 120000); await drain(s, voting({ copy: 2 }), TUESDAY + 120000);
  assert.equal((await s.all('SELECT * FROM xp_events')).length, 2);
});

test('weekly winners use pre-boundary copies while lifetime scores include Monday copies and old posts', async t => {
  const s = store(t);
  for (const id of ['A', 'B']) await post(s, id, SUNDAY);
  await copy(s, 'A', 'a-original', SUNDAY, 'post'); await copy(s, 'A', 'a-sunday', SUNDAY + 1);
  await copy(s, 'B', 'b-original', SUNDAY, 'post'); await copy(s, 'A', 'a-monday', MONDAY);
  await createVoteRuns(s, MONDAY);
  assert.equal(await s.one("SELECT * FROM vote_tasks t JOIN vote_runs r ON r.id=t.run_id WHERE r.kind='close' AND t.message_id='a-monday'"), null);
  const d = voting({ 'a-original': 2, 'a-sunday': 2, 'b-original': 3, 'a-monday': 10 });
  // Finish all message scans before closing; this gives close a newer live total to preserve.
  for (let i = 0; i < 5; i++) await scanVotes(s, d, MONDAY + i);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM scores ORDER BY post_id'), [{ post_id: 'A', votes: 14 }, { post_id: 'B', votes: 3 }]);
  await finishVoteRun(s, MONDAY + 5); await finishVoteRun(s, MONDAY + 6);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM weekly_winners'), [{ post_id: 'A', votes: 4 }]);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM featured ORDER BY post_id'), [{ post_id: 'A', votes: 14 }]);
  assert.deepEqual(await s.one("SELECT week,delivered_at FROM posts WHERE id='A'"), { week: weekKey(SUNDAY), delivered_at: SUNDAY });
  await createVoteRuns(s, MONDAY + 60000); await drain(s, voting({ 'a-monday': 1 }), MONDAY + 60000);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM scores ORDER BY post_id'), [{ post_id: 'A', votes: 1 }, { post_id: 'B', votes: 0 }]);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM weekly_winners'), [{ post_id: 'A', votes: 4 }]);
  assert.equal((await s.all('SELECT * FROM weekly_results')).length, 1);
});

test('weekly settlement waits out a per-route retry once and resumes its saved reaction page', async t => {
  const s = store(t);
  for (const [postId, messageId] of [['A', 'a-limited'], ['B', 'b-ready']] as const) {
    await post(s, postId, SUNDAY);
    await copy(s, postId, messageId, SUNDAY);
  }
  await s.run("UPDATE post_messages SET channel_id='other-channel' WHERE message_id='b-ready'");
  await createVoteRuns(s, MONDAY);
  // Isolate the weekly snapshot: a separate live poll may legitimately read the same copy.
  await s.run("UPDATE vote_runs SET status='superseded' WHERE kind='live'");
  s.db.sqlite.exec(`CREATE TEMP TABLE limited_updates(written_at INTEGER);
    CREATE TEMP TRIGGER count_limited_updates AFTER UPDATE ON vote_tasks WHEN NEW.message_id='a-limited'
    BEGIN INSERT INTO limited_updates VALUES(NEW.updated_at); END;`);
  const retryMs = 7 * 60_000;
  const d = voting({ 'a-limited': 2, 'b-ready': 1 });
  const getMessage = d.getMessage.bind(d), getUsers = d.getReactionUsers.bind(d);
  const reads: string[] = [];
  let limited = true;
  d.getMessage = (channel, id) => { reads.push('message:' + id); return getMessage(channel, id); };
  d.getReactionUsers = async (...args) => {
    const id = args[1];
    reads.push('users:' + id);
    if (id === 'a-limited' && limited) {
      limited = false;
      throw new DiscordError('rate limited', 429, retryMs, undefined,
        { isBotGlobal: false, retryAfterMs: retryMs, recorded: true });
    }
    return getUsers(...args);
  };
  await scanVotes(s, d, MONDAY);
  assert.deepEqual(await s.one("SELECT done,retry_at,updated_at FROM vote_tasks WHERE message_id='a-limited'"),
    { done: 0, retry_at: MONDAY + retryMs, updated_at: MONDAY });
  assert.deepEqual(await s.one("SELECT done,votes FROM vote_tasks WHERE message_id='b-ready'"), { done: 1, votes: 1 });
  for (const elapsed of [60_000, retryMs - 1]) {
    await scanVotes(s, d, MONDAY + elapsed);
    await finishVoteRun(s, MONDAY + elapsed);
  }
  assert.deepEqual(await s.all('SELECT * FROM limited_updates'), [{ written_at: MONDAY }]);
  assert.deepEqual(reads, ['message:a-limited', 'users:a-limited', 'message:b-ready', 'users:b-ready']);
  assert.equal(await s.one('SELECT * FROM weekly_results'), null);
  await scanVotes(s, d, MONDAY + retryMs);
  await finishVoteRun(s, MONDAY + retryMs);
  assert.deepEqual(reads.slice(4), ['users:a-limited']);
  assert.deepEqual(await s.one("SELECT done,votes,retry_at FROM vote_tasks WHERE message_id='a-limited'"),
    { done: 1, votes: 2, retry_at: 0 });
  assert.deepEqual(await s.all('SELECT post_id,votes FROM weekly_winners'), [{ post_id: 'A', votes: 2 }]);
});

test('close cannot finish until a recovered Sunday copy joins its snapshot', async t => {
  const s = store(t);
  await post(s, 'A', SUNDAY); await copy(s, 'A', 'a-original', SUNDAY);
  await createVoteRuns(s, MONDAY);
  await scanVotes(s, voting({ 'a-original': 1 }), MONDAY);
  await copy(s, 'A', 'b-recovered', SUNDAY + 1000);
  await finishVoteRun(s, MONDAY + 1);
  assert.equal((await s.all('SELECT * FROM weekly_results')).length, 0);
  await createVoteRuns(s, MONDAY + 2);
  await drain(s, voting({ 'a-original': 1, 'b-recovered': 2 }), MONDAY + 3);
  assert.deepEqual(await s.one('SELECT votes FROM weekly_winners'), { votes: 3 });
});

test('inactive and excluded selections never revive when copies receive more reactions', async t => {
  const s = store(t);
  await post(s, 'inactive'); await copy(s, 'inactive', 'a-inactive');
  await s.run("INSERT INTO featured(post_id,week,votes,selected_at,active) VALUES ('inactive',?,1,?,0)", [weekKey(TUESDAY), TUESDAY]);
  await post(s, 'excluded', TUESDAY, 'excluded'); await copy(s, 'excluded', 'b-excluded');
  const d = voting({ 'a-inactive': 2, 'b-excluded': 3 });
  const get = d.getMessage.bind(d);
  d.getMessage = async (channel,id) => { assert.notEqual(id, 'b-excluded'); return get(channel,id); };
  await createVoteRuns(s, TUESDAY); await drain(s, d, TUESDAY);
  assert.deepEqual(await s.all('SELECT post_id,active,votes FROM featured'), [{ post_id: 'inactive', active: 0, votes: 1 }]);
  assert.equal(await s.one("SELECT * FROM scores WHERE post_id='excluded'"), null);
  assert.equal(await s.one("SELECT * FROM xp_events WHERE post_id='excluded'"), null);
});

test('a migrated superseded close does not prevent the replacement copy-aware settlement', async t => {
  const s = store(t);
  await post(s, 'A', SUNDAY); await copy(s, 'A', 'copy', SUNDAY);
  await s.run("INSERT INTO vote_runs(id,week,kind,status,created_at) VALUES (?,?,'close','superseded',?)", [`close:${weekKey(SUNDAY)}`, weekKey(SUNDAY), MONDAY - 1]);
  await createVoteRuns(s, MONDAY); await drain(s, voting({ copy: 1 }), MONDAY);
  assert.deepEqual(await s.one('SELECT post_id,votes FROM weekly_winners'), { post_id: 'A', votes: 1 });
  assert.equal((await s.one<{ status: string }>('SELECT status FROM vote_runs WHERE id=?', [`close:${weekKey(SUNDAY)}`]))!.status, 'superseded');
});

test('copy scans, XP, immediate featuring and weekly settlement fit the real 44-query work budget', async t => {
  const s = store(t);
  for (const id of ['A', 'B']) { await post(s, id, SUNDAY); await copy(s, id, `message-${id}`, SUNDAY); }
  const bounded = new Store(s.db, 44);
  const owner = await bounded.lock('task:votes', MONDAY, 90000);
  await bounded.settings();
  await createVoteRuns(bounded, MONDAY);
  await scanVotes(bounded, voting({ 'message-A': 1, 'message-B': 1 }), MONDAY);
  await finishVoteRun(bounded, MONDAY);
  assert.ok(bounded.queries <= 44);
  assert.equal((await s.all('SELECT * FROM weekly_winners')).length, 2);
  await bounded.unlock('task:votes', owner!);
  const next = new Store(s.db, 44);
  await next.lock('task:votes', MONDAY + 60000, 90000); await next.settings();
  await createVoteRuns(next, MONDAY + 60000); await scanVotes(next, voting({ 'message-A': 1, 'message-B': 1 }), MONDAY + 60000); await finishVoteRun(next, MONDAY + 60000);
  assert.ok(next.queries <= 44);
  assert.equal((await s.all('SELECT * FROM scores')).length, 2);
  assert.equal((await s.all('SELECT * FROM featured')).length, 2);
});

test('an uncertain Sunday draw blocks weekly settlement until its real copy is recovered', async t => {
  const s = store(t);
  await post(s, 'A', SUNDAY); await copy(s, 'A', 'a-original', SUNDAY);
  await createVoteRuns(s, MONDAY);
  await scanVotes(s, voting({ 'a-original': 1 }), MONDAY);
  await s.run("INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at) VALUES ('interaction','A','channel',?)", [SUNDAY + 1000]);
  await finishVoteRun(s, MONDAY + 1);
  assert.equal((await s.all('SELECT * FROM weekly_results')).length, 0);
  await copy(s, 'A', 'b-recovered', SUNDAY + 2000);
  await s.run("UPDATE draw_responses SET status='sent',message_id='b-recovered' WHERE interaction_id='interaction'");
  await createVoteRuns(s, MONDAY + 2);
  await drain(s, voting({ 'a-original': 1, 'b-recovered': 2 }), MONDAY + 3);
  assert.deepEqual(await s.one('SELECT votes FROM weekly_winners'), { votes: 3 });
});

test('an older recovered first appearance moves candidacy out of the later week before settlement', async t => {
  const s = store(t);
  await post(s, 'A', SUNDAY); await copy(s, 'A', 'a-sunday', SUNDAY);
  await createVoteRuns(s, MONDAY);
  await scanVotes(s, voting({ 'a-sunday': 2 }), MONDAY);
  await copy(s, 'A', 'b-older', SUNDAY - 7 * 86400000);
  await finishVoteRun(s, MONDAY + 1);
  assert.equal((await s.all('SELECT * FROM weekly_winners')).length, 0);
  assert.deepEqual(await s.one('SELECT week FROM weekly_results'), { week: weekKey(SUNDAY) });
});

test('a confirmed deleted copy counts as zero, keeps its mapping and allows the remaining copies to finish', async t => {
  const s = store(t);
  await post(s, 'A'); await copy(s, 'A', 'a-deleted'); await copy(s, 'A', 'b-live');
  await s.run("INSERT INTO scores VALUES ('A',3,?)", [TUESDAY - 1]);
  await s.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('A',?,3,?)", [weekKey(TUESDAY), TUESDAY - 1]);
  await createVoteRuns(s, TUESDAY);
  const d = voting({ 'b-live': 1 });
  const get = d.getMessage.bind(d);
  d.getMessage = async (channel, id) => { if (id === 'a-deleted') throw new DiscordError('Unknown Message', 404, 0, 10008); return get(channel, id); };
  await drain(s, d, TUESDAY);
  assert.deepEqual(await s.one('SELECT votes FROM scores'), { votes: 1 });
  assert.deepEqual(await s.one('SELECT votes,active FROM featured'), { votes: 1, active: 1 });
  assert.equal((await s.all('SELECT * FROM post_messages')).length, 2);
  assert.deepEqual(await s.one("SELECT completed_cycle>0 AS done,votes,last_error FROM live_vote_messages WHERE message_id='a-deleted'"), { done: 1, votes: 0, last_error: null });
  assert.equal((await s.all('SELECT * FROM xp_events')).length, 1);
});

test('deletion during reaction pagination discards the partial receipt and issues no vote XP', async t => {
  const s = store(t);
  await post(s, 'A'); await copy(s, 'A', 'copy');
  await s.run("INSERT INTO scores VALUES ('A',9,?)", [TUESDAY - 1]);
  await createVoteRuns(s, TUESDAY);
  const d = {
    async getMessage() { return message('copy', 101); },
    async getReactionUsers(_channel: string, _id: string, _emoji: string, _type: number, after?: string) {
      if (after) throw new DiscordError('Unknown Message', 404, 0, 10008);
      return Array.from({ length: 100 }, (_, index) => ({ id: String(index + 1) }));
    },
  } as unknown as DiscordClient;
  await scanVotes(s, d, TUESDAY); await finishVoteRun(s, TUESDAY);
  assert.deepEqual(await s.one('SELECT votes FROM scores'), { votes: 0 });
  assert.deepEqual(await s.one('SELECT completed_cycle>0 AS done,votes FROM live_vote_messages'), { done: 1, votes: 0 });
  assert.equal((await s.all('SELECT * FROM xp_events')).length, 0);
  assert.equal((await s.one<{ status: string }>('SELECT status FROM vote_runs'))!.status, 'complete');
});

test('other 404 errors do not erase votes or complete an unread snapshot', async t => {
  for (const code of [undefined, 10003, 10014]) {
    const s = store(t);
    await post(s, 'A'); await copy(s, 'A', 'copy');
    await s.run("INSERT INTO scores VALUES ('A',9,?)", [TUESDAY - 1]);
    await createVoteRuns(s, TUESDAY);
    const d = { async getMessage() { throw new DiscordError('Not Found', 404, 0, code); } } as unknown as DiscordClient;
    await assert.rejects(scanVotes(s, d, TUESDAY), /Not Found/);
    await finishVoteRun(s, TUESDAY);
    assert.deepEqual(await s.one('SELECT votes FROM scores'), { votes: 9 });
    assert.deepEqual(await s.one('SELECT completed_cycle>0 AS done,last_error IS NOT NULL AS failed FROM live_vote_messages'), { done: 0, failed: 1 });
    assert.equal((await s.one<{ status: string }>('SELECT status FROM vote_runs'))!.status, 'pending');
  }
});
