import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createTestStore } from './helpers/d1.ts';
import { createVoteRuns, finishVoteRun, scanVotes } from '../src/voting.ts';
import { curate } from '../src/curation.ts';
import { dispatch, jobNonce, syncRole } from '../src/outbox.ts';
import { DiscordClient, DiscordError, type DiscordMessage, type DiscordUser, type MessagePayload } from '../src/discord/client.ts';
import { dayKey, weekKey } from '../src/domain/time.ts';
import { Store } from '../src/store.ts';
import type { Env } from '../src/types.ts';

const SUNDAY = Date.parse('2026-09-20T14:00:00Z');
const MONDAY = Date.parse('2026-09-20T16:05:00Z');
const settings = { post_channel: 'posts', featured_channel: 'featured', admin_channel: 'admin', bot_id: 'bot' };
type TestStore = ReturnType<typeof createTestStore>;
function store(t: TestContext): TestStore {
  const s = createTestStore();
  t.after(() => s.db.close());
  return s;
}
function env(s: TestStore, extra: Partial<Env> = {}): Env {
  return { DB: s.db, DISCORD_BOT_TOKEN: 'test', DISCORD_APPLICATION_ID: 'app', DISCORD_PUBLIC_KEY: '',
    DISCORD_GUILD_ID: 'guild', TASKS: { async run() {} }, ...extra };
}
function message(id: string, timestamp = new Date(SUNDAY).toISOString()): DiscordMessage {
  return { id, channel_id: 'posts', author: { id: 'bot', bot: true }, content: '', timestamp, edited_timestamp: null };
}
function discord(mock: Partial<DiscordClient>): DiscordClient { return mock as DiscordClient; }
async function seedPendingPost(s: TestStore, id: string, at: number): Promise<void> {
  await s.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status)
    VALUES (?,'example_author',?,?,'post',?,'pending')`,
    [id,`西格馬 ${id} 關鍵字怕鬼`,`https://example.org/post/${id}`,at]);
  await s.enqueue(`post:${id}`, 'post', 'posts', {postId:id}, at);
}
async function posted(s: TestStore, ids: string[], at = SUNDAY): Promise<void> {
  for (const id of ids) await seedPendingPost(s, id, at);
  for (const id of ids) await s.run(`UPDATE posts SET status='posted',channel_id='posts',message_id=?,delivered_at=?,week=? WHERE id=?`, [`msg-${id}`, at, weekKey(at), id]);
  await s.run("UPDATE outbox SET status='sent' WHERE kind='post'");
}
test('operational notices stay in diagnostics without sending or reconciling Discord messages', async t => {
  const s = store(t);
  for (const status of ['pending', 'sending', 'uncertain', 'sent']) {
    await s.enqueue(`notice:${status}`, 'notice', 'admin', { message: 'warning' }, SUNDAY);
    await s.run('UPDATE outbox SET status=?,message_id=? WHERE id=?', [status,status === 'sent' ? 'old-message' : null,`notice:${status}`]);
  }
  await s.alert('new-error', 'new failure', {}, SUNDAY);
  const noDiscord = new Proxy({}, { get() { throw new Error('notices must not call Discord'); } }) as DiscordClient;
  await dispatch(s, noDiscord, env(s), settings, SUNDAY + 2000);
  assert.deepEqual(await s.all('SELECT id,status,message_id FROM outbox ORDER BY id'), [
    {id:'notice:new-error:2026-09-20',status:'suppressed',message_id:null},
    {id:'notice:pending',status:'suppressed',message_id:null},
    {id:'notice:sending',status:'suppressed',message_id:null},
    {id:'notice:sent',status:'sent',message_id:'old-message'},
    {id:'notice:uncertain',status:'suppressed',message_id:null},
  ]);
  assert.equal((await s.one<{message:string}>("SELECT json_extract(payload,'$.message') AS message FROM outbox WHERE id='notice:new-error:2026-09-20'"))!.message,'new failure');
});

test('reaction scans resume pages of 100, exclude bots, and union normal/burst per emoji', async t => {
  const s = store(t);
  await posted(s, ['A']);
  await createVoteRuns(s, SUNDAY);
  const calls: string[] = [];
  const d = discord({
    async getMessage() { return { ...message('msg-A'), reactions: [
      { emoji: { id: null, name: '⭐' }, count: 105, count_details: { normal: 101, burst: 4 } },
      { emoji: { id: '999', name: 'sigma' }, count: 2, count_details: { normal: 2, burst: 0 } },
    ] }; },
    async getReactionUsers(_c, _m, emoji, type, after): Promise<DiscordUser[]> {
      calls.push(`${emoji}:${type}:${after ?? ''}`);
      if (emoji === 'sigma:999') return [{ id: '1' }, { id: '2' }];
      if (type === 1) return [{ id: '1' }, { id: '101' }, { id: '102' }, { id: '103', bot: true }];
      if (after === '100') return [{ id: '101' }];
      return Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1), bot: i === 99 }));
    },
  });
  await scanVotes(s, d, SUNDAY);
  assert.equal(await s.one('SELECT 1 FROM scores'), null);
  assert.ok(await s.one("SELECT message_id FROM live_vote_messages WHERE message_id='msg-A' AND state<>'{}'"));
  await finishVoteRun(s, SUNDAY);
  assert.equal((await s.all('SELECT * FROM scores')).length, 0);
  await scanVotes(s, d, SUNDAY + 60000);
  await finishVoteRun(s, SUNDAY + 60000);
  assert.deepEqual(calls, ['⭐:0:', '⭐:0:100', '⭐:1:', 'sigma:999:0:']);
  assert.equal((await s.one<{ votes: number }>('SELECT votes FROM scores'))!.votes, 103);
  assert.equal((await s.all('SELECT * FROM xp_events')).length, 101);
  assert.equal(await s.one("SELECT * FROM members WHERE user_id='100'"), null);
  assert.equal((await s.one<{ xp: number }>("SELECT xp FROM members WHERE user_id='1'"))!.xp, 10);

  // Cancelling all reactions updates the tally without clawing back previously earned XP.
  await createVoteRuns(s, SUNDAY + 900000);
  await scanVotes(s, discord({ async getMessage() { return message('msg-A'); } }), SUNDAY + 900000);
  await finishVoteRun(s, SUNDAY + 900000);
  assert.equal((await s.one<{ votes: number }>('SELECT votes FROM scores'))!.votes, 0);
  assert.equal((await s.one<{ xp: number }>("SELECT xp FROM members WHERE user_id='1'"))!.xp, 10);
});

test('a new post arriving during a live scan joins the next snapshot without deadlocking the current run', async t => {
  const s = store(t);
  await posted(s, ['Existing']);
  await createVoteRuns(s, SUNDAY);
  const firstRun = (await s.one<{ id: string }>("SELECT id FROM vote_runs WHERE kind='live'"))!.id;
  await posted(s, ['Arriving'], SUNDAY + 1000);
  await createVoteRuns(s, SUNDAY + 1000);
  assert.equal((await s.all('SELECT message_id FROM live_vote_messages')).length, 2);
  assert.equal(await s.one('SELECT 1 FROM vote_tasks WHERE run_id=?', [firstRun]), null);
  const d = discord({ async getMessage(_channel, id) { return message(id); } });
  await scanVotes(s, d, SUNDAY + 2000);
  await finishVoteRun(s, SUNDAY + 2000);
  assert.equal((await s.one<{ status: string }>('SELECT status FROM vote_runs WHERE id=?', [firstRun]))!.status, 'complete');
  assert.deepEqual(await s.all('SELECT post_id FROM scores'), [{ post_id: 'Existing' }]);
  await createVoteRuns(s, SUNDAY + 900000);
  await scanVotes(s, d, SUNDAY + 900000);
  await scanVotes(s, d, SUNDAY + 900001);
  await finishVoteRun(s, SUNDAY + 900002);
  assert.deepEqual(await s.all('SELECT post_id FROM scores ORDER BY post_id'), [{ post_id: 'Arriving' }, { post_id: 'Existing' }]);
});

test('weekly settlement selects all positive tied winners exactly once', async t => {
  const s = store(t);
  await posted(s, ['A', 'B', 'Zero']);
  await createVoteRuns(s, MONDAY);
  const d = discord({
    async getMessage(_c, id) { return { ...message(id), reactions: id === 'msg-Zero' ? [] : [{ emoji: { id: null, name: '⭐' }, count: 2 }] }; },
    async getReactionUsers() { return [{ id: 'one' }, { id: 'two' }]; },
  });
  for (let i = 0; i < 3; i++) await scanVotes(s, d, MONDAY + i);
  await finishVoteRun(s, MONDAY + 3);
  await finishVoteRun(s, MONDAY + 4);
  await createVoteRuns(s, MONDAY + 5);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM featured ORDER BY post_id'), [{ post_id: 'A', votes: 2 }, { post_id: 'B', votes: 2 }]);
  assert.equal((await s.all('SELECT * FROM weekly_results')).length, 1);
  await curate(s, settings, MONDAY);
  await curate(s, settings, MONDAY + 1);
  assert.equal((await s.all("SELECT * FROM outbox WHERE kind='weekly'")).length, 2);
});

test('all-zero week finishes without a featured post or weekly announcement', async t => {
  const s = store(t);
  await posted(s, ['Zero']);
  await createVoteRuns(s, MONDAY);
  await scanVotes(s, discord({ async getMessage() { return message('msg-Zero'); } }), MONDAY);
  await finishVoteRun(s, MONDAY);
  await curate(s, settings, MONDAY);
  assert.equal((await s.all('SELECT * FROM weekly_results')).length, 1);
  assert.equal((await s.all('SELECT * FROM featured')).length, 0);
  assert.equal((await s.all("SELECT * FROM outbox WHERE kind='weekly'")).length, 0);
});

test('partial Discord reads prevent weekly finalization and resume after retry', async t => {
  const s = store(t);
  await posted(s, ['A']);
  await createVoteRuns(s, MONDAY);
  let fail = true;
  const d = discord({
    async getMessage() { return { ...message('msg-A'), reactions: [{ emoji: { id: null, name: '⭐' }, count: 101 }] }; },
    async getReactionUsers(_c, _m, _e, _type, after) {
      if (!after) return Array.from({ length: 100 }, (_, i) => ({ id: String(i + 1) }));
      if (fail) throw new DiscordError('temporary failure', 503);
      return [{ id: '101' }];
    },
  });
  await assert.rejects(scanVotes(s, d, MONDAY), /temporary failure/);
  assert.equal((await s.all('SELECT * FROM vote_seen')).length, 100);
  await finishVoteRun(s, MONDAY);
  assert.equal((await s.all('SELECT * FROM weekly_results')).length, 0);
  assert.equal((await s.all('SELECT * FROM featured')).length, 0);
  fail = false;
  await scanVotes(s, d, MONDAY + 60000);
  await finishVoteRun(s, MONDAY + 60000);
  assert.equal((await s.one<{ votes: number }>('SELECT votes FROM featured'))!.votes, 101);
});

test('vote XP caps at 30 each Taipei day, records capped participation, and never awards it on later scans', async t => {
  const s = store(t);
  await posted(s, ['A', 'B', 'C', 'D']);
  const d = discord({
    async getMessage(_c, id) { return { ...message(id), reactions: [{ emoji: { id: null, name: '⭐' }, count: 1 }] }; },
    async getReactionUsers() { return [{ id: 'voter' }]; },
  });
  await createVoteRuns(s, SUNDAY);
  for (let i = 0; i < 4; i++) await scanVotes(s, d, SUNDAY + i);
  await finishVoteRun(s, SUNDAY + 4);
  assert.equal((await s.one<{ xp: number }>("SELECT xp FROM members WHERE user_id='voter'"))!.xp, 30);
  assert.equal((await s.all('SELECT * FROM xp_events WHERE xp=0')).length, 1);
  await createVoteRuns(s, MONDAY);
  for (let i = 0; i < 4; i++) await scanVotes(s, d, MONDAY + i);
  await finishVoteRun(s, MONDAY + 4);
  assert.equal((await s.all('SELECT * FROM xp_events')).length, 4);
  assert.equal((await s.one<{ xp: number }>("SELECT xp FROM members WHERE user_id='voter'"))!.xp, 30);
  assert.notEqual(dayKey(SUNDAY), dayKey(MONDAY));
});

test('daily archaeology completes each cycle before repeating and survives fresh Store instances', async t => {
  const s = store(t);
  await posted(s, ['A', 'B', 'Revoked']);
  for (const id of ['A', 'B', 'Revoked']) await s.run('INSERT INTO featured(post_id,week,votes,selected_at,keywords_ready,active) VALUES(?,?,?,?,1,?)', [id, weekKey(SUNDAY), 1, SUNDAY, id === 'Revoked' ? 0 : 1]);
  const enabled = { ...settings, archaeology_enabled: 'true' };
  const firstEvening = Date.parse('2026-09-21T12:00:00Z');
  await curate(s, enabled, firstEvening - 1);
  assert.equal((await s.all('SELECT * FROM archaeology')).length, 0);
  for (let day = 0; day < 4; day++) {
    const restarted = new Store(s.db, 1000);
    await curate(restarted, enabled, firstEvening + day * 86400000);
    await curate(restarted, enabled, firstEvening + day * 86400000 + 1);
    await dispatch(restarted, discord({async sendMessage(){return message(`archaeology-${day}`);}}), env(s), enabled, firstEvening + day * 86400000 + 2);
  }
  const draws = await s.all<{ post_id: string; cycle: number }>('SELECT post_id,cycle FROM archaeology ORDER BY day');
  assert.equal(draws.length, 4);
  assert.deepEqual(new Set(draws.slice(0, 2).map(x => x.post_id)), new Set(['A', 'B']));
  assert.deepEqual(new Set(draws.slice(2, 4).map(x => x.post_id)), new Set(['A', 'B']));
  assert.deepEqual(draws.map(x => x.cycle), [0, 0, 1, 1]);
  assert.equal((await s.all("SELECT * FROM outbox WHERE kind='daily'")).length, 4);
  assert.equal((await s.all("SELECT * FROM outbox WHERE kind='daily' AND status='sent'")).length, 4);
});

test('outbox marks an ambiguous send uncertain and recovers the existing message without resending', async t => {
  const s = store(t);
  await seedPendingPost(s, 'A', SUNDAY);
  let sends = 0;
  let sentPayload: MessagePayload | undefined;
  const d = discord({
    async sendMessage(_channel, payload) { sends++; sentPayload = payload; throw new DiscordError('lost response', 503); },
    async getMessages() { return [{ ...message('delivered'), nonce: sentPayload!.nonce }]; },
  });
  await dispatch(s, d, env(s), settings, SUNDAY);
  assert.equal((await s.one<{ status: string }>("SELECT status FROM outbox WHERE id='post:A'"))!.status, 'uncertain');
  // Notices are separate jobs; keep this assertion about the original delivery only.
  await s.run("UPDATE outbox SET status='sent' WHERE kind='notice'");
  await dispatch(s, d, env(s), settings, SUNDAY + 120000);
  assert.equal(sends, 1);
  assert.deepEqual(await s.one("SELECT status,message_id FROM posts WHERE id='A'"), { status: 'posted', message_id: 'delivered' });
});

test('outbox reconciliation errors preserve uncertainty so later retries never send blind', async t => {
  const s = store(t);
  await seedPendingPost(s, 'A', SUNDAY);
  await s.run("UPDATE outbox SET status='uncertain',attempted_at=? WHERE id='post:A'", [SUNDAY]);
  let reads = 0;
  let sends = 0;
  const nonce = await jobNonce('post:A');
  const d = discord({
    async getMessages() { reads++; if (reads === 1) throw new DiscordError('history unavailable', 503); return [{ ...message('delivered'), nonce }]; },
    async sendMessage() { sends++; return message('duplicate'); },
  });
  await dispatch(s, d, env(s), settings, SUNDAY + 120000);
  assert.equal((await s.one<{ status: string }>("SELECT status FROM outbox WHERE id='post:A'"))!.status, 'uncertain');
  await s.run("UPDATE outbox SET status='sent' WHERE kind='notice'");
  await dispatch(s, d, env(s), settings, SUNDAY + 240000);
  assert.equal(reads, 2);
  assert.equal(sends, 0);
});

test('plain post delivery recovers without nonce or embeds and excludes command replies and already-recorded messages', async t => {
  const s=store(t);
  await seedPendingPost(s, 'A', SUNDAY);
  let sentPayload:MessagePayload|undefined;
  let sends=0;
  const d=discord({
    async sendMessage(_channel,payload){sends++;sentPayload=payload;throw new DiscordError('lost response',503);},
    async getMessages(){return [
      {...message('command'),content:sentPayload!.content!,interaction_metadata:{id:'interaction'}},
      {...message('recorded'),content:sentPayload!.content!},
      {...message('delivered'),content:sentPayload!.content!},
      {...message('old',new Date(SUNDAY-60000).toISOString()),content:sentPayload!.content!},
    ];},
  });
  await dispatch(s,d,env(s),settings,SUNDAY);
  assert.equal(sentPayload?.embeds,undefined);
  await s.run("UPDATE outbox SET status='sent' WHERE kind='notice'");
  await s.run("INSERT INTO outbox(id,kind,payload,created_at,next_at,status,message_id) VALUES ('old','daily','{}',?,?,'sent','recorded')",[SUNDAY,SUNDAY]);
  await dispatch(s,d,env(s),settings,SUNDAY+120000);
  assert.equal(sends,1);
  assert.deepEqual(await s.one("SELECT status,message_id FROM posts WHERE id='A'"),{status:'posted',message_id:'delivered'});
});

test('two matching plain messages leave delivery uncertain rather than guessing or duplicating', async t=>{
  const s=store(t);
  await seedPendingPost(s, 'A', SUNDAY);
  let content='';let sends=0;
  const d=discord({
    async sendMessage(_channel,payload){sends++;content=payload.content!;throw new DiscordError('lost response',503);},
    async getMessages(){return [{...message('first'),content},{...message('second'),content}];},
  });
  await dispatch(s,d,env(s),settings,SUNDAY);
  await s.run("UPDATE outbox SET status='sent' WHERE kind='notice'");
  await dispatch(s,d,env(s),settings,SUNDAY+120000);
  assert.equal(sends,1);
  assert.equal((await s.one<{status:string}>("SELECT status FROM outbox WHERE id='post:A'"))!.status,'uncertain');
});

test('plain delivery reconciliation retains a match while paging and verifies the complete send window',async t=>{
  const s=store(t);
  await seedPendingPost(s, 'A', SUNDAY);
  const content='西格馬 A 關鍵字怕鬼';
  await s.run("UPDATE outbox SET status='uncertain',attempted_at=?,payload=? WHERE id='post:A'",[SUNDAY,JSON.stringify({postId:'A',contentSnapshot:content})]);
  let pages=0,sends=0;
  const delivered={...message('delivered',new Date(SUNDAY+5000).toISOString()),content};
  const d=discord({
    async getMessages(_channel,options){
      pages++;
      if(!options?.before) return [delivered,...Array.from({length:99},(_,i)=>({...message(`filler-${i}`,new Date(SUNDAY+1000).toISOString()),content:'另一段話'}))];
      assert.equal(options.before,'filler-98');
      return [message('older',new Date(SUNDAY-60000).toISOString())];
    },
    async getMessage(_channel,id){assert.equal(id,'delivered');return delivered;},
    async sendMessage(){sends++;return message('duplicate');},
  });
  await dispatch(s,d,env(s),settings,SUNDAY+120000);
  assert.equal((await s.one<{status:string}>("SELECT status FROM outbox WHERE id='post:A'"))!.status,'uncertain');
  await dispatch(s,d,env(s),settings,SUNDAY+180000);
  assert.equal(pages,2);assert.equal(sends,0);
  assert.equal((await s.one<{message_id:string}>("SELECT message_id FROM posts WHERE id='A'"))!.message_id,'delivered');
});

test('weekly, archaeology and bubble deliveries use the same plain post presentation',async t=>{
  const s=store(t);
  await posted(s,['A']);
  await s.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('A','2026-09-14',5,?)",[SUNDAY]);
  for(const kind of ['weekly','daily','bubble']) {
    const payload={postId:'A',...(kind==='daily'?{day:dayKey(SUNDAY)}:{}),...(kind==='bubble'?{replyTo:'trigger'}:{})};
    await s.enqueue(`test:${kind}`,kind,'posts',payload,SUNDAY);
    let sent:MessagePayload|undefined;
    await dispatch(s,discord({async sendMessage(_channel,p){sent=p;return message(kind);}}),env(s),settings,SUNDAY);
    assert.equal(sent?.content,'西格馬 A 關鍵字怕鬼');
    assert.equal(sent?.embeds,undefined);
    assert.equal(sent?.message_reference?.message_id,kind==='bubble'?'trigger':undefined);
    assert.equal((await s.one<{message_id:string}>("SELECT message_id FROM posts WHERE id='A'"))!.message_id,'msg-A');
  }
});

test('recovered Sunday posts use the original Discord message time for weekly eligibility', async t => {
  const s = store(t);
  const sentAt = Date.parse('2026-09-20T15:59:00Z');
  await seedPendingPost(s, 'A', sentAt);
  await s.run("UPDATE outbox SET status='uncertain',attempted_at=? WHERE id='post:A'", [sentAt]);
  const nonce = await jobNonce('post:A');
  const d = discord({ async getMessages() { return [{ ...message('delivered', new Date(sentAt).toISOString()), nonce }]; } });
  await dispatch(s, d, env(s), settings, MONDAY);
  assert.deepEqual(await s.one("SELECT week,delivered_at FROM posts WHERE id='A'"), { week: weekKey(sentAt), delivered_at: sentAt });
  assert.notEqual(weekKey(sentAt), weekKey(MONDAY));
});

test('weekly settlement waits for uncertain Sunday delivery and includes it after recovery', async t => {
  const s = store(t);
  await posted(s, ['Known']);
  const sentAt = Date.parse('2026-09-20T15:59:00Z');
  await seedPendingPost(s, 'Recover', sentAt);
  await s.run("UPDATE outbox SET status='uncertain',attempted_at=? WHERE id='post:Recover'", [sentAt]);
  await createVoteRuns(s, MONDAY);
  const votes = discord({
    async getMessage(_c, id) { return { ...message(id), reactions: [{ emoji: { id: null, name: '⭐' }, count: id === 'recovered-message' ? 3 : 1 }] }; },
    async getReactionUsers(_c, id) { return id === 'recovered-message' ? [{ id: 'one' }, { id: 'two' }, { id: 'three' }] : [{ id: 'one' }]; },
  });
  await scanVotes(s, votes, MONDAY);
  await finishVoteRun(s, MONDAY);
  assert.equal((await s.all('SELECT * FROM weekly_results')).length, 0);
  const nonce = await jobNonce('post:Recover');
  await dispatch(s, discord({ async getMessages() { return [{ ...message('recovered-message', new Date(sentAt).toISOString()), nonce }]; } }), env(s), settings, MONDAY + 1);
  // The recovered post exists before the next createVoteRuns call; it must not be omitted.
  await finishVoteRun(s, MONDAY + 2);
  assert.equal((await s.all('SELECT * FROM weekly_results')).length, 0);
  await createVoteRuns(s, MONDAY + 3);
  await scanVotes(s, votes, MONDAY + 4);
  await finishVoteRun(s, MONDAY + 5);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM featured ORDER BY post_id'), [{ post_id: 'Recover', votes: 3 }]);
  assert.deepEqual(await s.all('SELECT post_id,votes FROM weekly_winners'), [{ post_id: 'Recover', votes: 3 }]);
});

test('role retries retain XP, add the new tier before removing old/retired tiers, and preserve unrelated roles', async t => {
  const s = store(t);
  await s.run('INSERT INTO members(user_id,xp,updated_at) VALUES(?,?,?)', ['member', 150, SUNDAY]);
  await s.run('INSERT INTO tier_roles(tier,role_id) VALUES(0,\'old-tier\'),(1,\'new-tier\')');
  await s.set('retired_tier_roles', JSON.stringify(['retired-tier']));
  await s.enqueue('roles:member', 'roles', null, { userId: 'member' }, SUNDAY);
  let fail = true;
  const calls: string[] = [];
  let memberRoles = ['old-tier', 'retired-tier', 'unrelated'];
  const d = discord({
    async getMe() { return { id: 'bot', bot: true }; },
    async getRoles() { return [
      { id: 'guild', name: '@everyone', position: 0, permissions: '0', managed: false },
      { id: 'bot-role', name: 'bot', position: 10, permissions: String(1 << 28), managed: false },
      ...['old-tier', 'new-tier', 'retired-tier', 'unrelated'].map((id, i) => ({ id, name: id, position: i + 1, permissions: '0', managed: false })),
    ]; },
    async getMember(_g, id) { return { roles: id === 'bot' ? ['bot-role'] : [...memberRoles] }; },
    async addRole(_g, _u, role) { calls.push(`add:${role}`); if (fail) throw new DiscordError('role temporarily forbidden', 403); memberRoles.push(role); },
    async removeRole(_g, _u, role) { calls.push(`remove:${role}`); memberRoles = memberRoles.filter(r => r !== role); },
  });
  await dispatch(s, d, env(s), settings, SUNDAY);
  assert.deepEqual(calls, ['add:new-tier']);
  assert.equal((await s.one<{ xp: number }>("SELECT xp FROM members WHERE user_id='member'"))!.xp, 150);
  assert.equal((await s.one<{ status: string }>("SELECT status FROM outbox WHERE id='roles:member'"))!.status, 'pending');
  await s.run("UPDATE outbox SET status='sent' WHERE kind='notice'");
  fail = false;
  await dispatch(s, d, env(s), settings, SUNDAY + 120000);
  assert.deepEqual(calls, ['add:new-tier', 'add:new-tier', 'remove:old-tier', 'remove:retired-tier']);
  assert.deepEqual(memberRoles, ['unrelated', 'new-tier']);
  assert.equal((await s.one<{ status: string }>("SELECT status FROM outbox WHERE id='roles:member'"))!.status, 'sent');
});

test('role synchronization assigns newer equal-position tiers and rejects higher or privileged roles', async t => {
  const s = store(t);
  await s.run('INSERT INTO members(user_id,xp,updated_at) VALUES(?,?,?)', ['member', 5, SUNDAY]);
  await s.run("INSERT INTO tier_roles(tier,role_id) VALUES(0,'900000000000000003')");
  const roles = [
    { id: '100', name: '@everyone', position: 0, permissions: '0', managed: false },
    { id: '900000000000000001', name: 'Bot', position: 1, permissions: String(1n << 28n), managed: true },
    { id: '900000000000000003', name: 'Tier', position: 1, permissions: '0', managed: false },
  ];
  const assigned: string[] = [];
  const d = discord({
    async getMe() { return { id: 'bot', bot: true }; },
    async getRoles() { return roles; },
    async getMember(_guild, id) { return { roles: id === 'bot' ? ['900000000000000001'] : ['unrelated'] }; },
    async addRole(_guild, _user, role) { assigned.push(role); },
    async removeRole() { throw new Error('must preserve unrelated roles'); },
  });
  const configuredEnv = env(s, { DISCORD_GUILD_ID: '100' });
  await syncRole(s, d, configuredEnv, 'member');
  assert.deepEqual(assigned, ['900000000000000003']);
  roles[1]!.id = '900000000000000004';
  d.getMember = async (_guild, id) => ({ roles: id === 'bot' ? [roles[1]!.id] : ['unrelated'] });
  await assert.rejects(syncRole(s, d, configuredEnv, 'member'), /高於機器人/);
  roles[1]!.id = '900000000000000001';
  roles[2]!.permissions = '8';
  await assert.rejects(syncRole(s, d, configuredEnv, 'member'), /額外權限/);
  assert.deepEqual(assigned, ['900000000000000003']);
});
