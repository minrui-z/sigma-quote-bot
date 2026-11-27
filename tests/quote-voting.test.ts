import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createTestStore } from './helpers/d1.ts';
import { queueMention } from '../src/mentions.ts';
import { curate } from '../src/curation.ts';
import { createVoteRuns, finishVoteRun, scanVotes } from '../src/voting.ts';
import { dayKey, weekKey } from '../src/domain/time.ts';
import type { DiscordClient, DiscordMessage, DiscordUser } from '../src/discord/client.ts';

const COLLECTED = Date.parse('2026-10-19T01:00:00Z');
const OLD = COLLECTED - 60 * 86_400_000;
type TestStore = ReturnType<typeof createTestStore>;
function store(t: TestContext) { const s = createTestStore(); t.after(() => s.db.close()); return s; }
async function quote(s: TestStore, id = 'discord:100', text = '這次一定。應該吧。', historical = 1) {
  await s.run(`INSERT INTO posts(id,author,text,url,published_at,kind,first_seen,status,delivered_at,week)
    VALUES (?,'member',?,?,?,'quote',?,'posted',?,?)`,
    [id, text, `https://discord.com/channels/guild/channel/${id.slice(8)}`, new Date(OLD).toISOString(), COLLECTED, COLLECTED, weekKey(COLLECTED)]);
  await s.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES (?,'guild','channel',?,'member','原作者',?,?,?,1)`, [id, id.slice(8), OLD, COLLECTED, historical]);
  await s.run(`INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES (?,?,'channel','source',?)`, [id.slice(8), id, OLD]);
}
function message(id: string, reactions: DiscordMessage['reactions'] = []): DiscordMessage {
  return { id, channel_id: 'channel', author: { id: 'member' }, content: '', timestamp: new Date(OLD).toISOString(), edited_timestamp: null, reactions };
}
function client(reactions: Record<string, Record<string, DiscordUser[]>>): DiscordClient {
  return {
    async getMessage(_channel: string, id: string) {
      return message(id, Object.entries(reactions[id] || {}).map(([name, users]) => ({ emoji: { name, id: null }, count: users.length })));
    },
    async getReactionUsers(_channel: string, id: string, emoji: string) { return reactions[id]?.[emoji] ?? []; },
  } as unknown as DiscordClient;
}
async function drain(s: TestStore, discord: DiscordClient, now: number) {
  for (let i = 0; i < 60; i++) {
    await scanVotes(s, discord, now + i); await finishVoteRun(s, now + i);
    if (!await s.one("SELECT id FROM vote_runs WHERE status='pending'")) return;
  }
  assert.fail('quote voting did not complete');
}

test('direct tags can select member-authored guild quotes before, during and after their hall membership', async t => {
  const s = store(t);
  const ids = ['discord:100', 'discord:101', 'discord:102'];
  for (const id of ids) await quote(s, id, '原句', 0);
  await s.run(`INSERT INTO featured(post_id,week,votes,selected_at,active) VALUES ('discord:100',?,4,?,1),('discord:101',?,40,?,0)`,
    [weekKey(COLLECTED), COLLECTED, weekKey(COLLECTED), COLLECTED]);
  for (const [index, id] of ids.entries()) {
    // Isolate each candidate so this verifies eligibility without a probabilistic assertion.
    await s.run('UPDATE quote_sources SET media_missing=1');
    await s.run('UPDATE quote_sources SET media_missing=0 WHERE post_id=?', [id]);
    const tag: DiscordMessage = { ...message(`tag${index}`), timestamp: new Date(COLLECTED).toISOString(), content: '<@bot>', mentions: [{ id: 'bot', bot: true }] };
    assert.equal(await queueMention(s, tag, 'bot', COLLECTED), true);
    const job = await s.one<{ payload: string }>('SELECT payload FROM outbox WHERE id=?', [`mention:tag${index}`]);
    assert.equal(JSON.parse(job!.payload).postId, id);
  }
});

test('old source timestamps do not move a collected quote out of its collection week', async t => {
  const s = store(t); await quote(s);
  await s.run(`INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES ('copy','discord:100','channel','draw',?)`, [COLLECTED + 100]);
  assert.deepEqual(await s.one('SELECT week,delivered_at FROM posts'), { week: weekKey(COLLECTED), delivered_at: COLLECTED });
  await createVoteRuns(s, COLLECTED);
  assert.equal(await s.one("SELECT id FROM vote_runs WHERE kind='close'"), null);
  await drain(s, client({ '100': { '⭐': [{ id: 'old' }] } }), COLLECTED);
  const nextWeek = COLLECTED + 7 * 86_400_000;
  await createVoteRuns(s, nextWeek);
  await drain(s, client({ '100': { '⭐': [{ id: 'old' }] }, copy: { '⭐': [{ id: 'new' }] } }), nextWeek);
  assert.deepEqual(await s.one('SELECT week,post_id,votes FROM weekly_winners'), { week: weekKey(COLLECTED), post_id: 'discord:100', votes: 2 });
});

test('historical vote baselines do not award XP, later users earn once across emojis and copies, and cancellation only changes votes', async t => {
  const s = store(t); await quote(s);
  await s.run(`INSERT INTO xp_events(id,user_id,kind,post_id,day,at,xp) VALUES ('vote:old:discord:100','old','vote','discord:100',?,?,0)`, [dayKey(COLLECTED), COLLECTED]);
  await s.run(`INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES ('copy','discord:100','channel','draw',?)`, [COLLECTED + 100]);
  const reactions = { '100': { '⭐': [{ id: 'old' }, { id: 'new' }, { id: 'robot', bot: true }], '🔥': [{ id: 'new' }] }, copy: { '⭐': [{ id: 'old' }, { id: 'new' }] } };
  await createVoteRuns(s, COLLECTED); await drain(s, client(reactions), COLLECTED);
  assert.deepEqual(await s.one('SELECT votes FROM scores'), { votes: 5 });
  assert.deepEqual(await s.all('SELECT user_id,xp FROM xp_events ORDER BY user_id'), [{ user_id: 'new', xp: 10 }, { user_id: 'old', xp: 0 }]);
  assert.deepEqual(await s.all('SELECT user_id,xp FROM members'), [{ user_id: 'new', xp: 10 }]);
  await createVoteRuns(s, COLLECTED + 60_000); await drain(s, client({}), COLLECTED + 60_000);
  assert.deepEqual(await s.one('SELECT votes FROM scores'), { votes: 0 });
  await createVoteRuns(s, COLLECTED + 120_000); await drain(s, client(reactions), COLLECTED + 120_000);
  assert.equal((await s.all('SELECT * FROM xp_events')).length, 2);
  assert.deepEqual(await s.all('SELECT user_id,xp FROM members'), [{ user_id: 'new', xp: 10 }]);
});

test('an incomplete historical baseline cannot grant old voters XP before collection confirmation finishes', async t => {
  const s = store(t); await quote(s);
  await s.run('UPDATE quote_sources SET baseline_complete=0');
  await createVoteRuns(s, COLLECTED); await drain(s, client({ '100': { '⭐': [{ id: 'old' }] } }), COLLECTED);
  assert.equal(await s.one('SELECT * FROM xp_events'), null);
});

test('pure image hall quotes generate no automatic keywords and retain manual aliases', async t => {
  const s = store(t); await quote(s, 'discord:100', '');
  await s.run(`INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('discord:100',?,4,?)`, [weekKey(COLLECTED), COLLECTED]);
  await s.run(`INSERT INTO keywords(post_id,word,origin) VALUES ('discord:100','別再說了','manual')`);
  await curate(s, {}, COLLECTED);
  assert.deepEqual(await s.all('SELECT word,origin FROM keywords'), [{ word: '別再說了', origin: 'manual' }]);
  assert.deepEqual(await s.one('SELECT keywords_ready,keywords_indexed FROM featured'), { keywords_ready: 1, keywords_indexed: 1 });
});

test('weekly guild champions keep only the latest twenty in the hall without excluding earlier quotes', async t => {
  const s = store(t);
  for (let i = 0; i < 22; i++) {
    const id = `discord:${100 + i}`;
    await quote(s, id);
    await s.run(`INSERT INTO weekly_winners(week,post_id,votes,selected_at) VALUES (?,?,4,?)`, [weekKey(COLLECTED), id, COLLECTED + i]);
    await s.run(`INSERT INTO featured(post_id,week,votes,selected_at) SELECT post_id,week,votes,selected_at FROM weekly_winners WHERE post_id=?`, [id]);
  }
  assert.equal((await s.all('SELECT post_id FROM featured WHERE active=1')).length, 20);
  assert.deepEqual(await s.one("SELECT active,retired FROM featured WHERE post_id='discord:100'"), { active: 0, retired: 1 });
  assert.equal((await s.all("SELECT id FROM posts WHERE status='posted'")).length, 22);
});
