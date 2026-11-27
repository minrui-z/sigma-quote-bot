import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { collectQuotes, queueQuoteCandidate } from '../src/quotes/index.ts';
import { quoteExclusionReason } from '../src/quotes/eligibility.ts';
import { handleInteraction, type SigmaInteraction } from '../src/interactions.ts';
import type { DiscordClient, DiscordMessage, DiscordUser } from '../src/discord/client.ts';
import type { Env } from '../src/types.ts';
import { createTestStore } from './helpers/d1.ts';
import { Store } from '../src/store.ts';

const NOW = Date.parse('2026-10-19T04:00:00Z');
const SETTINGS = { quote_enabled: 'true', quote_cutover_at: String(NOW - 86_400_000) };
type TestStore = ReturnType<typeof createTestStore>;
async function setup(t: TestContext) {
  const store = createTestStore(); t.after(() => store.db.close());
  await store.run("INSERT INTO chat_channels(channel_id) VALUES ('11')");
  const env: Env = { DB: store.db, TASKS: { async run() {} }, DISCORD_BOT_TOKEN: 'test', DISCORD_APPLICATION_ID: '99', DISCORD_GUILD_ID: '10', DISCORD_PUBLIC_KEY: '' };
  return { store, env };
}
function message(content = '我今天換了一支筆', id = '22', raw = 2, extra: Partial<DiscordMessage> = {}): DiscordMessage {
  return { id, channel_id: '11', author: { id: '33' }, content, timestamp: new Date(NOW - 30 * 86_400_000).toISOString(), edited_timestamp: null,
    reactions: [{ emoji: { id: null, name: '😎' }, count: raw }], ...extra };
}
function discord(saved: DiscordMessage, users: DiscordUser[] = [{ id: '1' }, { id: '2' }]): DiscordClient {
  return { async getMessage() { return saved; }, async getReactionUsers() { return users; } } as unknown as DiscordClient;
}
function manual(id = '22'): SigmaInteraction {
  return { id: '200', guild_id: '10', channel_id: '11', member: { user: { id: '44' }, permissions: '32' },
    data: { name: 'sig', options: [{ name: '補文', options: [{ name: '連結', value: `https://discord.com/channels/10/11/${id}` }] }] } };
}

const ACTIVITIES = [
  '有人要一起看電影嗎？',
  '週末有人要一起吃晚餐嗎？想來的按表情',
  '有人要打LOL嗎',
  '明天要不要一起吃飯',
  '想來的按表情',
  '參加的下面+1',
];
const STATEMENTS = ['我想吃火鍋', '今天跨年我一個人', '我今天換了一支筆'];
const TAGS: Partial<DiscordMessage>[] = [
  { content: '<@123> 我今天換了一支筆' },
  { content: '<@!123> 原來如此' },
  { content: '<@&123> 我先走' },
  { content: '@everyone 我先走' },
  { content: '@here 我先走' },
  { content: '沒有文字標記的回覆', type: 19, mentions: [{ id: '123' }] },
  { content: '角色標註資料', mention_roles: ['123'] },
  { content: '全體標註資料', mention_everyone: true },
  { content: '`<@123>` 連範例標記也先不收' },
];

test('two verified human reactions collect; one reaction remains a candidate even for administrator imports', async t => {
  const { store, env } = await setup(t); const saved = message(undefined, '22', 1);
  const result = await handleInteraction(manual(), env, new Store(store.db, 32), discord(saved, [{ id: '1' }]), NOW);
  assert.equal(result.flags, 64);
  await collectQuotes(store, discord(saved, [{ id: '1' }]), SETTINGS, NOW, '10');
  assert.equal(await store.one('SELECT id FROM posts'), null);
  assert.deepEqual(await store.one('SELECT raw_count,manual FROM quote_candidates'), { raw_count: 1, manual: 1 });
  saved.reactions![0]!.count = 2;
  await queueQuoteCandidate(store, saved, NOW + 1, true);
  await collectQuotes(store, discord(saved), SETTINGS, NOW + 1, '10');
  assert.deepEqual(await store.one('SELECT id,status FROM posts'), { id: 'discord:22', status: 'posted' });
  assert.deepEqual(await store.one('SELECT votes FROM scores'), { votes: 2 });
  assert.deepEqual(await store.all('SELECT user_id,xp FROM xp_events ORDER BY user_id'), [{ user_id: '1', xp: 0 }, { user_id: '2', xp: 0 }]);
});

test('two reactions still exclude bots and union the same human normal/burst reaction', async t => {
  for (const burst of [false, true]) {
    const { store } = await setup(t); const saved = message();
    if (burst) saved.reactions![0]!.count_details = { normal: 1, burst: 1 };
    await queueQuoteCandidate(store, saved, NOW);
    await collectQuotes(store, discord(saved, burst ? [{ id: '1' }] : [{ id: '1' }, { id: 'bot', bot: true }]), SETTINGS, NOW, '10');
    assert.equal(await store.one('SELECT id FROM posts'), null);
    assert.equal(await store.one('SELECT * FROM xp_events'), null);
  }
});

test('one human using two distinct emoji satisfies the two-reaction policy and receives one historical baseline', async t => {
  const { store } = await setup(t); const saved = message();
  saved.reactions = [{ emoji: { id: null, name: '😎' }, count: 1 }, { emoji: { id: null, name: '👍' }, count: 1 }];
  await queueQuoteCandidate(store, saved, NOW);
  await collectQuotes(store, discord(saved, [{ id: '1' }]), SETTINGS, NOW, '10');
  assert.deepEqual(await store.one('SELECT votes FROM scores'), { votes: 2 });
  assert.deepEqual(await store.all('SELECT user_id,xp FROM xp_events'), [{ user_id: '1', xp: 0 }]);
});

test('activity invitations are excluded while ordinary personal statements remain eligible', () => {
  for (const text of ACTIVITIES) assert.equal(quoteExclusionReason(message(text)), 'activity', text);
  for (const text of STATEMENTS) assert.equal(quoteExclusionReason(message(text)), null, text);
});

test('all member, role, everyone, reply and raw-code tags remain excluded even when an administrator imports the message', async t => {
  const { store, env } = await setup(t);
  for (const [index, tag] of TAGS.entries()) {
    const saved = message(undefined, String(100 + index), 2, tag);
    assert.equal(quoteExclusionReason(saved), 'mentions');
    assert.equal(await queueQuoteCandidate(store, saved, NOW), false);
    const result = await handleInteraction(manual(saved.id), env, new Store(store.db, 32), discord(saved), NOW);
    assert.equal(result.flags, 64);
    assert.match(result.content!, /不能|不收|收不了|標註|標記/u);
  }
  assert.equal(await store.one('SELECT * FROM quote_candidates'), null);
  assert.equal(await store.one('SELECT * FROM posts'), null);
  assert.equal(await store.one('SELECT * FROM xp_events'), null);
});

test('administrator imports cannot bypass the activity exclusion or age override it into the library', async t => {
  const { store, env } = await setup(t);
  for (const [index, activity] of ACTIVITIES.entries()) {
    const saved = message(activity, String(200 + index), 20, { timestamp: new Date(NOW - 120 * 86_400_000).toISOString() });
    const result = await handleInteraction(manual(saved.id), env, new Store(store.db, 32), discord(saved), NOW);
    assert.equal(result.flags, 64);
    assert.match(result.content!, /不能|不收|收不了|揪|活動/u);
  }
  assert.equal(await store.one('SELECT * FROM quote_candidates'), null);
  assert.equal(await store.one('SELECT * FROM posts'), null);
});

test('confirmation rechecks the latest message and drops queued candidates edited into a tag or invitation', async t => {
  const { store } = await setup(t);
  const changes = [{ content: '明天要不要一起吃飯' }, { mentions: [{ id: '55' }], type: 19 }];
  for (const [index, changed] of changes.entries()) {
    const saved = message(undefined, String(300 + index));
    assert.equal(await queueQuoteCandidate(store, saved, NOW), true);
    Object.assign(saved, changed);
    await collectQuotes(store, discord(saved), SETTINGS, NOW + 1, '10');
  }
  assert.equal(await store.one('SELECT * FROM quote_candidates'), null);
  assert.equal(await store.one('SELECT * FROM posts'), null);
  assert.equal(await store.one('SELECT * FROM xp_events'), null);
});

test('a stored quote withdrawn by the new policy stays withdrawn even if its current message no longer contains the tag', async t => {
  const { store, env } = await setup(t);
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES ('discord:22','33','<@55> 舊收藏','https://discord.com/channels/10/11/22','quote',?,'excluded')`, [NOW]);
  await store.run("INSERT INTO members(user_id,xp,updated_at) VALUES ('1',55,?)", [NOW]);
  const saved = message('改完了，現在沒有標記');
  assert.equal(await queueQuoteCandidate(store, saved, NOW, true), false);
  const result = await handleInteraction(manual(), env, new Store(store.db, 32), discord(saved), NOW);
  assert.equal(result.flags, 64);
  assert.match(result.content!, /撤下|撤選/u);
  assert.deepEqual(await store.one('SELECT status FROM posts'), { status: 'excluded' });
  assert.deepEqual(await store.one('SELECT xp FROM members'), { xp: 55 });
  assert.equal(await store.one('SELECT * FROM quote_candidates'), null);
});
