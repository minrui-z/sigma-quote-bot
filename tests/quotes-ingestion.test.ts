import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DiscordError, type DiscordClient, type DiscordMessage, type DiscordUser } from '../src/discord/client.ts';
import { collectQuotes, queueQuoteCandidate, scanQuotes } from '../src/quotes/index.ts';
import { weekKey } from '../src/domain/time.ts';
import { Store, type Bind } from '../src/store.ts';
import { createTestStore } from './helpers/d1.ts';

const NOW = Date.parse('2026-10-19T04:00:00Z');
const DAY = 86_400_000;
const settings = { quote_enabled: 'true', quote_cutover_at: String(NOW - 60_000) };
const snowflake = (at: number, sequence = 0) => (((BigInt(at) - 1_420_070_400_000n) << 22n) + BigInt(sequence)).toString();
type TestStore = ReturnType<typeof createTestStore>;
async function setup(t: TestContext, channels = ['channel']): Promise<TestStore> {
 const store = createTestStore(); t.after(() => store.db.close());
 for (const channel of channels) await store.run('INSERT INTO chat_channels(channel_id) VALUES(?)', [channel]);
 return store;
}
function message(count = 4, at = NOW - 1000, content = '到底誰在裝'): DiscordMessage {
 return { id: snowflake(at), channel_id: 'channel', author: { id: 'author', username: '某人' },
  content, timestamp: new Date(at).toISOString(), edited_timestamp: null,
  reactions: [{ emoji: { id: null, name: '👍' }, count }] };
}
function client(saved: DiscordMessage, users: DiscordUser[] = Array.from({ length: 4 }, (_, i) => ({ id: String(i + 1) }))): DiscordClient {
 return { async getMessage() { return saved; }, async getReactionUsers() { return users; } } as unknown as DiscordClient;
}

test('one reaction stays only as private metadata; two verified human reactions collect silently', async t => {
 const store = await setup(t); const saved = message(1);
 assert.equal(await queueQuoteCandidate(store, saved, NOW), true);
 assert.equal((await store.one<{ raw_count: number }>('SELECT raw_count FROM quote_candidates'))!.raw_count, 1);
 const columns = store.db.sqlite.prepare('PRAGMA table_info(quote_candidates)').all().map(row => row.name);
 assert.ok(!columns.includes('text') && !columns.includes('content'));
 let reads = 0;
 const discord = client(saved, [{ id: '1' }, { id: '2' }]); const get = discord.getMessage.bind(discord);
 discord.getMessage = async (...args) => { reads++; return get(...args); };
 await collectQuotes(store, discord, settings, NOW, 'guild'); assert.equal(reads, 0);
 saved.reactions![0].count = 2; await queueQuoteCandidate(store, saved, NOW + 1);
 await collectQuotes(store, discord, settings, NOW + 1, 'guild');
 assert.deepEqual(await store.one('SELECT id,text,status,week,first_seen,delivered_at FROM posts'), {
  id: `discord:${saved.id}`, text: saved.content, status: 'posted', week: weekKey(NOW), first_seen: NOW + 1, delivered_at: NOW + 1,
 });
 assert.deepEqual(await store.one('SELECT kind,sent_at FROM post_messages'), { kind: 'source', sent_at: NOW - 1000 });
 assert.deepEqual(await store.one('SELECT votes FROM scores'), { votes: 2 });
 assert.equal((await store.all('SELECT * FROM outbox')).length, 0);
 assert.equal((await store.all('SELECT * FROM quote_candidates')).length, 0);
 assert.equal(await queueQuoteCandidate(store, saved, NOW + 2), false);
 assert.equal((await store.all('SELECT * FROM posts')).length, 1);
});

test('same emoji normal and burst users count once, bots never count, different emoji still add votes', async t => {
 const store = await setup(t); const saved = message(8);
 saved.reactions = [
  { emoji: { id: 'custom', name: 'sigma' }, count: 6, count_details: { normal: 4, burst: 2 } },
  { emoji: { id: null, name: '😎' }, count: 2 },
 ];
 await queueQuoteCandidate(store, saved, NOW);
 const discord = { async getMessage() { return saved; },
  async getReactionUsers(_channel: string, _message: string, emoji: string, type: number) {
   if (emoji === '😎') return [{ id: '1' }, { id: '2' }];
   return type === 0 ? [{ id: '1' }, { id: '2' }, { id: 'bot', bot: true }] : [{ id: '1' }, { id: 'bot', bot: true }];
  } } as unknown as DiscordClient;
 await collectQuotes(store, discord, settings, NOW, 'guild');
 assert.equal(await store.one('SELECT * FROM posts'), null, 'third reaction page has not finished');
 await collectQuotes(store, discord, settings, NOW + 60_000, 'guild');
 assert.deepEqual(await store.one('SELECT votes FROM scores'), { votes: 4 });
 assert.equal((await store.all('SELECT * FROM xp_events')).length, 0, 'new quotes still earn normal future vote XP');
});

test('two total reactions with a bot or duplicate burst do not meet the real human threshold', async t => {
 for (const users of [[{ id: '1' }, { id: 'bot', bot: true }], [{ id: '1' }, { id: '1' }]]) {
  const store = await setup(t); const saved = message(2); await queueQuoteCandidate(store, saved, NOW);
  await collectQuotes(store, client(saved, users), settings, NOW, 'guild');
  assert.equal(await store.one('SELECT * FROM posts'), null); assert.equal(await store.one('SELECT * FROM quote_candidates'), null);
 }
});

test('historical collection uses collection week and atomically seals every voter XP baseline without changing members', async t => {
 const store = await setup(t); const saved = message(2, NOW - 30 * DAY);
 await store.run("INSERT INTO members VALUES('1',75,?)", [NOW - DAY]);
 await queueQuoteCandidate(store, saved, NOW);
 await collectQuotes(store, client(saved, [{ id: '1' }, { id: '2' }]), settings, NOW, 'guild');
 assert.deepEqual(await store.one('SELECT week,delivered_at,published_at FROM posts'), {
  week: weekKey(NOW), delivered_at: NOW, published_at: saved.timestamp,
 });
 assert.deepEqual(await store.one('SELECT original_at,collected_at,historical,baseline_complete FROM quote_sources'),
  { original_at: NOW - 30 * DAY, collected_at: NOW, historical: 1, baseline_complete: 1 });
 assert.equal((await store.all("SELECT * FROM xp_events WHERE kind='vote' AND xp=0")).length, 2);
 assert.deepEqual(await store.one("SELECT id,user_id,post_id FROM xp_events WHERE user_id='1'"),
  { id: `vote:1:discord:${saved.id}`, user_id: '1', post_id: `discord:${saved.id}` });
 assert.deepEqual(await store.all('SELECT user_id,xp FROM members'), [{ user_id: '1', xp: 75 }]);
 assert.equal((await store.all('SELECT * FROM outbox')).length, 0);
 await store.run("INSERT INTO post_messages VALUES('copy',?,'channel','draw',?)", [`discord:${saved.id}`, NOW - 40 * DAY]);
 assert.deepEqual(await store.one('SELECT week,delivered_at FROM posts'), { week: weekKey(NOW), delivered_at: NOW });
});

test('pure images, GIFs and multiple attached images collect with identifiers only; embeds and video do not', async t => {
 const store = await setup(t); const saved = message(4, NOW - 1000, '');
 saved.attachments = [
  { id: 'png', filename: '圖片.png', url: 'https://cdn.discordapp.com/attachments/private-signed.png' },
  { id: 'gif', filename: '動圖.GIF', url: 'https://cdn.discordapp.com/attachments/private-signed.gif' },
  { id: 'video', filename: '不收.mp4' },
 ];
 await queueQuoteCandidate(store, saved, NOW); await collectQuotes(store, client(saved), settings, NOW, 'guild');
 assert.deepEqual(await store.all('SELECT attachment_id,filename,position FROM quote_media ORDER BY position'), [
  { attachment_id: 'png', filename: '圖片.png', position: 0 }, { attachment_id: 'gif', filename: '動圖.GIF', position: 1 },
 ]);
 assert.deepEqual(await store.one('SELECT text,image_url FROM posts'), { text: '', image_url: null });
 assert.ok(!JSON.stringify(await store.all('SELECT * FROM quote_media')).includes('private-signed'));
 const empty = message(4, NOW - 2000, ''); empty.embeds = [{ image: { url: 'https://example.com/preview.png' } }];
 assert.equal(await queueQuoteCandidate(store, empty, NOW), false);
});

test('reaction pagination is durable, limited to two pages per call, and cannot collect an incomplete snapshot', async t => {
 const store = await setup(t); const saved = message(204); await queueQuoteCandidate(store, saved, NOW);
 const afters: Array<string | undefined> = [];
 const discord = { async getMessage() { return saved; }, async getReactionUsers(_channel: string, _id: string, _emoji: string, _type: number, after?: string) {
  afters.push(after); const start = Number(after ?? 0); return Array.from({ length: start < 200 ? 100 : 4 }, (_, i) => ({ id: String(start + i + 1) }));
 } } as unknown as DiscordClient;
 await collectQuotes(store, discord, settings, NOW, 'guild');
 assert.deepEqual(afters, [undefined, '100']); assert.equal(await store.one('SELECT * FROM posts'), null);
 assert.equal((await store.all('SELECT * FROM quote_candidate_seen')).length, 200);
 await collectQuotes(store, discord, settings, NOW + 60_000, 'guild');
 assert.deepEqual(afters, [undefined, '100', '200']);
 assert.deepEqual(await store.one('SELECT votes FROM scores'), { votes: 204 });
});

test('90-day cutoff is inclusive; manual old messages still need enabled channels and two reactions', async t => {
 const store = await setup(t); const exact = message(4, NOW - 90 * DAY); const old = message(4, NOW - 90 * DAY - 1);
 assert.equal(await queueQuoteCandidate(store, exact, NOW), true); assert.equal(await queueQuoteCandidate(store, old, NOW), false);
 assert.equal(await queueQuoteCandidate(store, old, NOW, true), true);
 await collectQuotes(store, client(old), settings, NOW, 'guild');
 assert.deepEqual(await store.one('SELECT original_at FROM quote_sources'), { original_at: NOW - 90 * DAY - 1 });
 await store.run('UPDATE chat_channels SET enabled=0');
 const disabled = message(4, NOW - 2000); assert.equal(await queueQuoteCandidate(store, disabled, NOW, true), false);
});

test('bots, webhooks, system messages and commands are ignored; explicit withdrawals never reenter', async t => {
 const store = await setup(t);
 const inputs = [
  { ...message(), author: { id: 'bot', bot: true } }, { ...message(), webhook_id: 'webhook' },
  { ...message(), type: 7 }, { ...message(), content: '/sig 抽籤' }, { ...message(), interaction_metadata: { id: 'interaction' } },
 ];
 for (const saved of inputs) assert.equal(await queueQuoteCandidate(store, saved, NOW), false);
 const saved = message(); await queueQuoteCandidate(store, saved, NOW); await collectQuotes(store, client(saved), settings, NOW, 'guild');
 await store.run("UPDATE posts SET status='excluded'"); assert.equal(await queueQuoteCandidate(store, saved, NOW + 1), false);
 assert.equal((await store.all('SELECT * FROM posts')).length, 1);
});

test('history scan freezes the round bounds, resumes pages and fairly rotates across 24 channels under budget', async t => {
 const channels = Array.from({ length: 24 }, (_, i) => `channel-${String(i).padStart(2, '0')}`);
 const store = await setup(t, channels); const calls: Array<{ channel: string; before?: string }> = [];
 const discord = { async getMessages(channel: string, options: { before?: string }) {
  calls.push({ channel, before: options.before });
  return Array.from({ length: 100 }, (_, i) => ({ ...message(4, NOW - 1000 - i * 1000),
    id: snowflake(NOW - 1000 - i * 1000, Number(channel.slice(-2))), channel_id: channel }));
 } } as unknown as DiscordClient;
 const bounded = new Store(store.db, 44); await bounded.lock('task:quote-scan', NOW); await bounded.settings();
 await scanQuotes(bounded, discord, settings, NOW, 'guild');
 assert.equal(calls.length, 3); assert.deepEqual(calls.map(call => call.channel), channels.slice(0, 3));
 assert.ok(bounded.queries <= 37); assert.equal((await store.all('SELECT * FROM quote_candidates')).length, 300);
 const snapshots = await store.all('SELECT channel_id,upper_id,cutoff_at,before_id FROM quote_scan_channels WHERE round_started_at IS NOT NULL');
 for (const row of snapshots as Array<{ channel_id: string; upper_id: string; cutoff_at: number; before_id: string }>) {
  assert.equal(row.upper_id, snowflake(NOW + 1)); assert.equal(row.cutoff_at, NOW - 90 * DAY);
  assert.equal(row.before_id, snowflake(NOW - 100_000, Number(row.channel_id.slice(-2))));
 }
 const next = new Store(store.db, 44); await scanQuotes(next, discord, settings, NOW + 60_000, 'guild');
 assert.deepEqual(calls.slice(3).map(call => call.channel), channels.slice(3, 6)); assert.ok(next.queries <= 35);
});

test('history scan repeats completed rounds to discover late reactions without posting or granting chat XP', async t => {
 const store = await setup(t); const saved = message(0, NOW - DAY); let reads = 0;
 const discord = { ...client(saved), async getMessages() { reads++; return [saved]; } } as unknown as DiscordClient;
 await scanQuotes(store, discord, settings, NOW, 'guild');
 assert.equal(reads, 1, 'do not start another completed round in the same invocation');
 assert.equal(await store.one('SELECT * FROM quote_candidates'),null,'quiet historical messages need no candidate receipt');
 await collectQuotes(store, discord, settings, NOW, 'guild'); assert.equal(await store.one('SELECT * FROM posts'), null);
 saved.reactions![0].count = 4; await scanQuotes(store, discord, settings, NOW + 60_000, 'guild');
 await collectQuotes(store, discord, settings, NOW + 60_000, 'guild');
 assert.equal((await store.all('SELECT * FROM posts')).length, 1); assert.equal((await store.all('SELECT * FROM outbox')).length, 0);
 assert.equal((await store.all("SELECT * FROM xp_events WHERE kind='chat'")).length, 0);
});

test('a single enabled channel can checkpoint without scanning disabled channels or rewriting a rotation index', async t => {
 const store = await setup(t);
 store.db.sqlite.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<2000)
   INSERT INTO chat_channels(channel_id,enabled) SELECT 'disabled-'||n,0 FROM ids;
   INSERT INTO quote_scan_channels(channel_id) SELECT channel_id FROM chat_channels WHERE enabled=0;`);
 const prepare = store.db.prepare.bind(store.db);
 let initialize = '', choose = '', checkpoint = '';
 store.db.prepare = sql => {
  if (sql.startsWith('INSERT OR IGNORE INTO quote_scan_channels')) initialize = sql;
  if (sql.startsWith('SELECT q.*')) choose = sql;
  if (sql.startsWith('UPDATE quote_scan_channels SET before_id=')) checkpoint = sql;
  return prepare(sql);
 };
 const calls: string[] = [];
 const discord = { async getMessages(channel: string) { calls.push(channel); return []; } } as unknown as DiscordClient;
 await scanQuotes(store, discord, settings, NOW, 'guild');
 assert.deepEqual(calls, ['channel']);
 assert.ok(initialize && choose && checkpoint);
 for (const analyzed of [false, true]) {
  if (analyzed) store.db.sqlite.exec('ANALYZE');
  const plan = (sql: string, ...args: Bind[]) => store.db.sqlite.prepare('EXPLAIN QUERY PLAN '+sql)
   .all(...args).map(row => row.detail).join('\n');
  assert.match(plan(initialize), /USING COVERING INDEX chat_channels_enabled/u);
  const selection = plan(choose, NOW, '[]');
  assert.match(selection, /USING COVERING INDEX chat_channels_enabled/u);
  assert.match(selection, /SEARCH q USING INDEX sqlite_autoindex_quote_scan_channels_1/u);
 }
 const update = store.db.sqlite.prepare('EXPLAIN '+checkpoint).all(null,NOW,1,1,1,NOW,'channel');
 assert.ok(!update.some(row => row.opcode === 'IdxInsert' || row.opcode === 'IdxDelete'),
  'saving a page checkpoint should update only the row');
});

test('a quiet history page invalidates partial verification without creating candidates for the quiet messages', async t => {
 const store = await setup(t), saved = message(4);
 await queueQuoteCandidate(store,saved,NOW,true);
 const page = [saved,...Array.from({length:98},(_,i)=>message(i%2,NOW-2000-i))];
 const scan = {async getMessages(){return page;}} as unknown as DiscordClient;
 const verifying = {async getMessage(){return saved;},async getReactionUsers(){
  saved.reactions![0].count=1;
  await scanQuotes(store,scan,settings,NOW+1,'guild');
  return [{id:'1'},{id:'2'},{id:'3'},{id:'4'}];
 }} as unknown as DiscordClient;
 await collectQuotes(store,verifying,settings,NOW,'guild');
 assert.equal(await store.one('SELECT id FROM posts'),null);
 assert.deepEqual(await store.all('SELECT message_id,manual,raw_count,state FROM quote_candidates'),[
  {message_id:saved.id,manual:1,raw_count:1,state:'{}'}]);
 assert.equal(await store.one('SELECT * FROM quote_candidate_seen'),null);
 saved.reactions![0].count=2;
 await scanQuotes(store,scan,settings,NOW+60_000,'guild');
 await collectQuotes(store,client(saved,[{id:'5'},{id:'6'}]),settings,NOW+60_000,'guild');
 assert.deepEqual(await store.one('SELECT votes FROM scores'),{votes:2});
});

test('rate limits persist Discord defer and page cursors, while transient errors stay in backend records', async t => {
 const store = await setup(t); const saved = message(); await queueQuoteCandidate(store, saved, NOW);
 const discord = { async getMessage() { throw new DiscordError('rate limited', 429, 120_000); } } as unknown as DiscordClient;
 await collectQuotes(store, discord, settings, NOW, 'guild');
 assert.deepEqual(await store.one("SELECT value FROM settings WHERE key='discord_retry_at'"), { value: String(NOW + 120_000) });
 assert.deepEqual(await store.one('SELECT retry_at,failure_count FROM quote_candidates'), { retry_at: NOW + 120_000, failure_count: 1 });
 assert.equal((await store.all('SELECT * FROM outbox')).length, 0);
 const broken = { async getMessages() { throw new DiscordError('service unavailable', 503); } } as unknown as DiscordClient;
 await scanQuotes(store, broken, settings, NOW + 130_000, 'guild');
 assert.deepEqual(await store.one('SELECT round,before_id,last_error FROM quote_scan_channels'), {
  round: 0, before_id: snowflake(NOW + 130_001), last_error: 'service unavailable',
 });
});

test('concurrent refreshed reactions invalidate partial receipts instead of collecting a stale snapshot', async t => {
 const store = await setup(t); const saved = message(); await queueQuoteCandidate(store, saved, NOW);
 let refreshed = false;
 const discord = { async getMessage() { return saved; }, async getReactionUsers() {
  if (!refreshed) { refreshed = true; saved.reactions![0].count = 5; await queueQuoteCandidate(store, saved, NOW + 1); }
  return Array.from({ length: 4 }, (_, i) => ({ id: String(i + 1) }));
 } } as unknown as DiscordClient;
 await collectQuotes(store, discord, settings, NOW, 'guild');
 assert.equal(await store.one('SELECT * FROM posts'), null); assert.equal((await store.all('SELECT * FROM quote_candidate_seen')).length, 0);
 await collectQuotes(store, discord, settings, NOW + 60_000, 'guild');
 assert.deepEqual(await store.one('SELECT votes FROM scores'), { votes: 4 });
});

test('collector fits the real task query budget including historical XP and two reaction pages', async t => {
 const store = await setup(t); const saved = message(4, NOW - DAY);
 saved.reactions = [{ emoji: { id: null, name: '👍' }, count: 4, count_details: { normal: 4, burst: 1 } }];
 await queueQuoteCandidate(store, saved, NOW); const bounded = new Store(store.db, 44);
 await bounded.lock('task:quote-collect', NOW); await bounded.settings();
 await collectQuotes(bounded, client(saved), settings, NOW, 'guild');
 assert.ok(bounded.queries <= 37); assert.equal((await store.all('SELECT * FROM quote_sources')).length, 1);
});

test('the actual minute collector query skips 50,000 quiet observations through the partial ready index', async t => {
 const store = await setup(t);
 await store.run(`INSERT INTO quote_candidates(message_id,channel_id,original_at,discovered_at,observed_at,raw_count,fingerprint)
  WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<50000)
  SELECT 'quiet-'||n,'channel',?,?,?,0,'[]' FROM ids`, [NOW, NOW, NOW]);
 const saved = message(2); await queueQuoteCandidate(store, saved, NOW);
 const actual = new Store(store.db, 35);
 const read = actual.one.bind(actual);
 let candidateSql = '', candidateArgs: Bind[] = [];
 actual.one = async <T>(sql: string, args: Bind[] = []): Promise<T | null> => {
  if (sql.includes('FROM quote_candidates q')) { candidateSql = sql; candidateArgs = args; }
  return read<T>(sql, args);
 };
 const discord = { async getMessage() { throw new DiscordError('synthetic temporary failure', 503); } } as unknown as DiscordClient;
 await collectQuotes(actual, discord, settings, NOW, 'guild');
 assert.ok(candidateSql, 'the production candidate selection was not observed');
 for (const analyzed of [false, true]) {
  if (analyzed) store.db.sqlite.exec('ANALYZE');
  const plan = store.db.sqlite.prepare(`EXPLAIN QUERY PLAN ${candidateSql}`).all(...candidateArgs);
  const detail = plan.map(row => String(row.detail)).join('\n');
  assert.match(detail, /SCAN q USING INDEX quote_candidates_ready/u);
  assert.doesNotMatch(detail, /quote_candidates_due|USE TEMP B-TREE/u);
 }
 assert.ok(actual.queries <= 32, 'a failed candidate must leave budget to record a retry and unlock');
});

test('unchanged rescans perform no candidate writes and preserve partial state, observation time and backoff', async t => {
 const store = await setup(t); const saved = message(4, NOW - DAY);
 let snapshot = saved;
 const discord = { async getMessages() { return [snapshot]; } } as unknown as DiscordClient;
 await scanQuotes(store, discord, settings, NOW, 'guild');
 await store.run('UPDATE quote_candidates SET state=?,retry_at=?,last_error=?,failure_count=2 WHERE message_id=?',
  [JSON.stringify({ emojis: [{ emoji: '👍', key: 'unicode:👍', burst: false }], index: 0, type: 0, after: '100' }), NOW + 600_000, 'retained retry', saved.id]);
 await store.run('INSERT INTO quote_candidate_seen VALUES(?,?,?)', [saved.id, 'unicode:👍', '100']);
 store.db.sqlite.exec(`CREATE TABLE candidate_write_audit(message_id TEXT);
  CREATE TRIGGER audit_candidate_update AFTER UPDATE ON quote_candidates BEGIN
    INSERT INTO candidate_write_audit VALUES(NEW.message_id);
  END;`);
 const before = await store.one('SELECT * FROM quote_candidates');
 await scanQuotes(store, discord, settings, NOW + 60_000, 'guild');
 assert.deepEqual(await store.one('SELECT * FROM quote_candidates'), before);
 assert.equal((await store.all('SELECT * FROM candidate_write_audit')).length, 0);
 assert.equal((await store.all('SELECT * FROM quote_candidate_seen')).length, 1);
 assert.equal(await queueQuoteCandidate(store, saved, NOW + 120_000), true, 'replayed eligible candidates remain accepted');
 assert.equal((await store.all('SELECT * FROM candidate_write_audit')).length, 0);
 assert.deepEqual(await store.one('SELECT * FROM quote_candidates'), before);

 assert.equal(await queueQuoteCandidate(store, saved, NOW + 180_000, true), true);
 const promoted = await store.one<{ manual: number; observed_at: number; state: string; retry_at: number }>('SELECT manual,observed_at,state,retry_at FROM quote_candidates');
 assert.deepEqual(promoted, { manual: 1, observed_at: NOW + 180_000,
  state: (before as { state: string }).state, retry_at: NOW + 600_000 });
 assert.equal((await store.all('SELECT * FROM candidate_write_audit')).length, 1);

 snapshot = { ...saved, reactions: [{ emoji: { id: null, name: '👍' }, count: 5 }] };
 await scanQuotes(store, discord, settings, NOW + 240_000, 'guild');
 assert.deepEqual(await store.one('SELECT manual,raw_count,observed_at,state,retry_at FROM quote_candidates'),
  { manual: 1, raw_count: 5, observed_at: NOW + 240_000, state: '{}', retry_at: 0 });
 assert.equal((await store.all('SELECT * FROM candidate_write_audit')).length, 2);
 assert.equal((await store.all('SELECT * FROM quote_candidate_seen')).length, 0);
});

const mentionCases: Array<[string, Partial<DiscordMessage> & { mention_roles?: string[]; mention_everyone?: boolean }]> = [
 ['direct user mention', { content: '<@123> 你這句會被收嗎' }],
 ['nickname user mention', { content: '<@!123> 你這句會被收嗎' }],
 ['resolved reply mention without a marker in the body', { type: 19, content: '直接回這句', mentions: [{ id: '123' }], message_reference: { message_id: '122' } }],
 ['resolved mention metadata', { content: '本文沒有顯示標記', mentions: [{ id: '123' }] }],
 ['role mention marker', { content: '<@&456> 有人在嗎' }],
 ['role mention metadata', { content: '本文沒有顯示角色標記', mention_roles: ['456'] }],
 ['bold everyone mention', { content: '**@everyone** 都看看我' }],
 ['bold here mention', { content: '**@here** 都看看我' }],
 ['native everyone metadata', { content: '本文沒有顯示全體標記', mention_everyone: true }],
 ['raw mention inside inline code', { content: '這個範例是 `<@123>`' }],
 ['raw role mention inside a code block', { content: '```\n<@&456>\n```' }],
 ['image-only resolved mention', { content: '', mentions: [{ id: '123' }], attachments: [{ id: 'image', filename: 'image.png' }] }],
];
for (const [name, fields] of mentionCases) test(`tagged quotes are rejected from automatic and manual ingestion: ${name}`, async t => {
 const store = await setup(t); const saved = Object.assign(message(), fields);
 assert.equal(await queueQuoteCandidate(store, saved, NOW), false);
 assert.equal(await queueQuoteCandidate(store, saved, NOW, true), false);
 const discord = { async getMessages() { return [saved]; } } as unknown as DiscordClient;
 await scanQuotes(store, discord, settings, NOW, 'guild');
 assert.equal((await store.all('SELECT * FROM quote_candidates')).length, 0);
 assert.equal((await store.all('SELECT * FROM posts')).length, 0);
});

test('a source edited to add a mention before collection is discarded without reading reactions or saving content', async t => {
 const store = await setup(t); const saved = message();
 await queueQuoteCandidate(store, saved, NOW, true);
 await store.run('INSERT INTO quote_candidate_seen VALUES(?,?,?)', [saved.id, 'unicode:👍', 'one']);
 saved.content = '補個標記 <@123>'; saved.mentions = [{ id: '123' }]; saved.edited_timestamp = new Date(NOW + 1000).toISOString();
 const discord = { async getMessage() { return saved; }, async getReactionUsers() { assert.fail('tagged source must be rejected before reading reactions'); } } as unknown as DiscordClient;
 await collectQuotes(store, discord, settings, NOW + 1000, 'guild');
 for (const table of ['quote_candidates', 'quote_candidate_seen', 'posts', 'quote_sources', 'quote_media', 'scores', 'xp_events']) {
  assert.equal((await store.all(`SELECT * FROM ${table}`)).length, 0, `${table} retained a tagged quote`);
 }
});

test('ordinary @username text, email addresses and untagged replies remain eligible', async t => {
 const store = await setup(t);
 for (const [index, content] of ['一般的 @username 文字', '聯絡我 ordinary@example.com', '這只是一般回覆'].entries()) {
  const saved = message(4, NOW - 1000 - index, content);
  saved.mentions = []; saved.type = 19; saved.message_reference = { message_id: '123' };
  assert.equal(await queueQuoteCandidate(store, saved, NOW), true);
 }
 assert.equal((await store.all('SELECT * FROM quote_candidates')).length, 3);
});

const activityInvitations = ['有人要一起看電影嗎？', '週末有人要一起吃晚餐嗎？想來的按表情',
 '有人要打LOL嗎', '明天要不要一起吃飯', '想來的按表情', '參加的下面+1',
 '大家要不要跨年？', '週五聚餐，有興趣的+1', '週末有人想打麻將嗎', '有人明天要一起吃飯嗎'];
for (const content of activityInvitations) test(`activity invitations stay out of automatic and manual quote ingestion: ${content}`, async t => {
 const store = await setup(t); const saved = message(2, NOW - 1000, content);
 assert.equal(await queueQuoteCandidate(store, saved, NOW), false);
 assert.equal(await queueQuoteCandidate(store, saved, NOW, true), false);
 const discord = { async getMessages() { return [saved]; } } as unknown as DiscordClient;
 await scanQuotes(store, discord, settings, NOW, 'guild');
 assert.equal((await store.all('SELECT * FROM quote_candidates')).length, 0);
});

test('a source edited into an RSVP invitation is removed before collecting its two reactions', async t => {
 const store = await setup(t); const saved = message(2); await queueQuoteCandidate(store, saved, NOW);
 saved.content = '參加的下面+1';
 const discord = { async getMessage() { return saved; }, async getReactionUsers() { assert.fail('activity source must not read reactions'); } } as unknown as DiscordClient;
 await collectQuotes(store, discord, settings, NOW, 'guild');
 assert.equal((await store.all('SELECT * FROM quote_candidates')).length, 0);
 assert.equal((await store.all('SELECT * FROM posts')).length, 0);
});

test('talking about food, a holiday or relationships without inviting anyone remains collectible', async t => {
 const store = await setup(t);
 for (const [index, content] of ['我想吃火鍋', '今天跨年我一個人', '我今天換了一支筆'].entries()) {
  const saved = message(2, NOW - 1000 - index, content);
  assert.equal(await queueQuoteCandidate(store, saved, NOW), true);
  await collectQuotes(store, client(saved, [{ id: '1' }, { id: '2' }]), settings, NOW, 'guild');
 }
 assert.equal((await store.all('SELECT * FROM posts')).length, 3);
});

test('reported invitations and sarcastic replies are not mistaken for asking the server to join', async t => {
 const store = await setup(t);
 for (const [index, content] of ['誰要你一起來了', '有人要我一起去吃飯，我拒絕了', '有人想叫我一起去'].entries()) {
  const saved = message(2, NOW - 1000 - index, content);
  assert.equal(await queueQuoteCandidate(store, saved, NOW), true);
 }
 assert.equal((await store.all('SELECT * FROM quote_candidates')).length, 3);
});
