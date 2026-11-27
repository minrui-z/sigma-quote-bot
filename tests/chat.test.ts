import test from 'node:test';
import assert from 'node:assert/strict';
import { pollChat } from '../src/chat.ts';
import { DiscordClient, DiscordError, type DiscordMessage } from '../src/discord/client.ts';
import { Store } from '../src/store.ts';
import { createTestDb, createTestStore, type TestDatabase } from './helpers/d1.ts';

const NOW = Date.parse('2026-09-21T12:00:00Z');
const compareIds = (a: string, b: string) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;

class ChatDiscord extends DiscordClient {
  messages: DiscordMessage[] = [];
  failures = new Map<string, Error>();
  listCalls: { channel: string; before?: string; after?: string; limit?: number }[] = [];
  constructor() { super('test'); }
  override async getMessages(channel: string, options: { before?: string; after?: string; limit?: number } = {}): Promise<DiscordMessage[]> {
    this.listCalls.push({ channel, ...options });
    return this.messages.filter((message) => message.channel_id === channel
      && (!options.before || compareIds(message.id, options.before) < 0)
      && (!options.after || compareIds(message.id, options.after) > 0))
      .sort((a, b) => compareIds(b.id, a.id)).slice(0, options.limit ?? 100);
  }
  override async getMessage(channel: string, id: string): Promise<DiscordMessage> {
    const failure = this.failures.get(id);
    if (failure) { this.failures.delete(id); throw failure; }
    const message = this.messages.find((message) => message.id === id && message.channel_id === channel);
    if (!message) throw new DiscordError('Deleted message', 404, 0, 10008);
    return message;
  }
}

function message(id: number, content = '我真的很怕鬼', at = NOW, user = 'user', channel = 'channel'): DiscordMessage {
  return { id: String(id), channel_id: channel, content, timestamp: new Date(at).toISOString(), author: { id: user }, edited_timestamp: null, type: 0 };
}

async function poll(db: TestDatabase, discord: ChatDiscord, now = NOW): Promise<void> {
  const store = new Store(db, 44);
  await pollChat(store, discord, {}, now);
  assert.ok(store.queries <= 44, `D1 query count: ${store.queries}`);
}

async function enable(store: Store, channel = 'channel', cursor: string | null = '100'): Promise<void> {
  await store.run('INSERT INTO chat_channels(channel_id,cursor) VALUES (?,?)', [channel, cursor]);
}

async function featured(store: Store, id = 'post', word = '怕鬼', votes = 10): Promise<void> {
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen) VALUES (?,'example_author',?,?,'post',?)`, [id, `精選內容${word}`, `https://example.org/@example_author/post/${id}`, NOW]);
  await store.run(`INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,'2026-09-14',?,?)`, [id, votes, NOW]);
  await store.run(`INSERT INTO keywords(post_id,word,origin) VALUES (?,?,'auto')`, [id, word]);
}

test('SQLite helper loads migrations and rolls back an entire failed batch', async (t) => {
  const db = createTestDb(); t.after(() => db.close());
  await assert.rejects(db.batch([
    db.prepare("INSERT INTO settings VALUES ('rollback-check','value')"),
    db.prepare("INSERT INTO keywords VALUES ('missing','keyword','auto',0)"),
  ]));
  assert.equal(await db.prepare("SELECT value FROM settings WHERE key='rollback-check'").first(), null);
});

test('enabling a channel establishes a baseline and only processes later messages', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store, 'channel', null);
  await featured(store);
  const discord = new ChatDiscord(); discord.messages = [message(100)];
  await poll(store.db, discord);
  assert.deepEqual(await store.one('SELECT cursor FROM chat_channels'), { cursor: '100' });
  assert.equal(await store.one('SELECT * FROM xp_events'), null);
  discord.messages.push(message(101));
  await poll(store.db, discord, NOW + 1000);
  assert.deepEqual(await store.one('SELECT xp FROM members WHERE user_id=?', ['user']), { xp: 5 });
  assert.deepEqual(await store.one("SELECT payload FROM outbox WHERE kind='bubble'"), { payload: '{"postId":"post","replyTo":"101"}' });
  assert.equal(await store.one('SELECT * FROM chat_pending'), null);
  assert.deepEqual(await store.one('SELECT cursor FROM chat_channels'), { cursor: '101' });
});

test('newest-first pagination retains all 205 messages and processes four at a time across restarts', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store);
  const discord = new ChatDiscord();
  discord.messages = Array.from({ length: 205 }, (_, index) => message(index + 101, `西格馬訊息${index}`, NOW - 1000, `member${index}`));
  await poll(store.db, discord);
  assert.deepEqual(await store.one('SELECT cursor FROM chat_channels'), { cursor: '104' });
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM chat_pending'))?.n, 201);
  assert.ok(discord.listCalls.some((call) => call.before));
  for (let run = 1; run <= 51; run++) await poll(store.db, discord, NOW + run);
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM xp_events'))?.n, 205);
  assert.deepEqual(await store.one('SELECT cursor FROM chat_channels'), { cursor: '305' });
  assert.equal(await store.one('SELECT * FROM chat_pending'), null);
  assert.deepEqual((await store.all<{ name: string }>('PRAGMA table_info(chat_pending)')).map((row) => row.name), ['channel_id', 'message_id']);
});

test('a failed message read preserves its position, and retry does not award earlier messages twice', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store);
  const discord = new ChatDiscord();
  discord.messages = [message(101, '西格馬文字甲', NOW - 2), message(102, '西格馬文字乙', NOW - 1), message(103, '西格馬文字丙')];
  discord.failures.set('103', new DiscordError('temporary failure', 503));
  await assert.rejects(poll(store.db, discord), /temporary failure/);
  assert.deepEqual(await store.one('SELECT cursor FROM chat_channels'), { cursor: '102' });
  assert.deepEqual(await store.one('SELECT xp FROM members'), { xp: 10 });
  await poll(store.db, discord, NOW + 60000);
  assert.deepEqual(await store.one('SELECT cursor FROM chat_channels'), { cursor: '103' });
  assert.deepEqual(await store.one('SELECT xp FROM members'), { xp: 15 });
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM xp_events'))?.n, 3);
});

test('an unfinished backward scan resumes after restart before processing any newer messages', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store);
  const discord = new ChatDiscord();
  discord.messages = Array.from({ length: 305 }, (_, index) => message(index + 101, `西格馬訊息${index}`, NOW - 1000, `member${index}`));
  await poll(store.db, discord);
  assert.deepEqual(await store.one('SELECT cursor,scan_complete,scan_before FROM chat_channels'), { cursor: '100', scan_complete: 0, scan_before: '106' });
  assert.equal(await store.one('SELECT * FROM xp_events'), null);
  await poll(store.db, discord, NOW + 1);
  assert.deepEqual(await store.one('SELECT cursor,scan_complete FROM chat_channels'), { cursor: '104', scan_complete: 1 });
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM chat_pending'))?.n, 301);
});

test('a failed bubble enqueue rolls back its message record and XP before the cursor can advance', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store); await featured(store);
  const discord = new ChatDiscord(); discord.messages = [message(101)];
  store.db.sqlite.exec("CREATE TRIGGER reject_bubble BEFORE INSERT ON outbox WHEN NEW.kind='bubble' BEGIN SELECT RAISE(ABORT,'simulated failure'); END;");
  await assert.rejects(poll(store.db, discord), /simulated failure/);
  assert.deepEqual(await store.one('SELECT cursor FROM chat_channels'), { cursor: '100' });
  assert.equal(await store.one('SELECT * FROM xp_events'), null);
  assert.equal(await store.one('SELECT * FROM bubble_history'), null);
  store.db.sqlite.exec('DROP TRIGGER reject_bubble');
  await poll(store.db, discord, NOW + 1);
  assert.deepEqual(await store.one('SELECT xp FROM members'), { xp: 5 });
  assert.equal((await store.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='bubble'"))?.n, 1);
});

test('rapid repeated single-character messages earn XP across channels while replaying the same message ID does not', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store, 'one'); await enable(store, 'two', '200');
  const discord = new ChatDiscord();
  discord.messages = [
    message(101, '好', NOW - 3, 'user', 'one'),
    message(102, '好', NOW - 2, 'user', 'one'),
    message(201, '好', NOW - 1, 'user', 'two'),
  ];
  await poll(store.db, discord, NOW); await poll(store.db, discord, NOW + 1);
  assert.deepEqual(await store.one('SELECT xp FROM members'), { xp: 15 });
  discord.messages.push(message(103, ' 好 ', NOW, 'user', 'one'), message(202, '好', NOW, 'user', 'two'));
  await poll(store.db, discord, NOW + 2); await poll(store.db, discord, NOW + 3);
  assert.deepEqual(await store.one('SELECT xp FROM members'), { xp: 25 });
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM xp_events'))?.n, 5);
  // All five messages award XP; only the first one needs a Discord role assignment.
  assert.deepEqual(await store.one("SELECT status,revision FROM outbox WHERE kind='roles'"), { status: 'pending', revision: 1 });
  await store.run("UPDATE chat_channels SET cursor=CASE channel_id WHEN 'one' THEN '100' ELSE '200' END");
  await poll(store.db, discord, NOW + 4); await poll(store.db, discord, NOW + 5);
  assert.deepEqual(await store.one('SELECT xp FROM members'), { xp: 25 });
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM xp_events'))?.n, 5);
  assert.deepEqual(await store.one("SELECT revision FROM outbox WHERE kind='roles'"), { revision: 1 });
});

test('scheduler can select a particular enabled channel without reading another channel', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store, 'one'); await enable(store, 'two', '200');
  const discord = new ChatDiscord();
  discord.messages = [message(101, '西格馬文字甲', NOW, 'user-one', 'one'), message(201, '西格馬文字乙', NOW, 'user-two', 'two')];
  await pollChat(new Store(store.db), discord, {}, NOW, 'two');
  assert.deepEqual(await store.one('SELECT user_id,xp FROM members'), { user_id: 'user-two', xp: 5 });
  assert.ok(discord.listCalls.every((call) => call.channel === 'two'));
  assert.deepEqual(await store.one("SELECT cursor FROM chat_channels WHERE channel_id='one'"), { cursor: '100' });
});

test('chat XP cannot exceed 100 per Taipei day, even when all 21 messages are eligible', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store);
  const discord = new ChatDiscord();
  discord.messages = Array.from({ length: 21 }, (_, index) => message(101 + index, '好', NOW - (21 - index)));
  for (let run = 0; run < 6; run++) await poll(store.db, discord, NOW + run);
  assert.deepEqual(await store.one('SELECT xp FROM members'), { xp: 100 });
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM xp_events'))?.n, 21);
  assert.deepEqual(await store.one("SELECT xp FROM xp_events WHERE id='chat:121'"), { xp: 0 });
});

test('consecutive messages can bubble the same or different posts without cooldown, while replay remains idempotent', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store); await featured(store);
  const discord = new ChatDiscord(); discord.messages = [message(101), message(102, '又開始很怕鬼')];
  await poll(store.db, discord);
  assert.equal((await store.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='bubble'"))?.n, 2);
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM bubble_history'))?.n, 2);
  discord.messages.push(message(103, '我又開始怕鬼', NOW + 1000));
  await poll(store.db, discord, NOW + 1000);
  assert.equal((await store.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='bubble'"))?.n, 3);
  await featured(store, 'other', '健身');
  discord.messages.push(message(104, '我來開始健身', NOW + 1001));
  await poll(store.db, discord, NOW + 1001);
  assert.equal((await store.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='bubble'"))?.n, 4);
  await store.run("UPDATE chat_channels SET cursor='100'");
  await poll(store.db, discord, NOW + 1002);
  assert.equal((await store.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='bubble'"))?.n, 4);
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM xp_events'))?.n, 4);
});

test('withdrawn, blocked, stale, bot, webhook, edited and command messages do not bubble', async (t) => {
  const store = createTestStore(); t.after(() => store.db.close());
  await enable(store); await featured(store);
  const discord = new ChatDiscord();
  discord.messages = [
    message(101, '我真的很怕鬼', NOW - 300_001),
    { ...message(102), author: { id: 'robot', bot: true } },
    { ...message(103), webhook_id: 'hook' },
    { ...message(104), edited_timestamp: new Date(NOW).toISOString() },
    message(105, '/sig 怕鬼'),
  ];
  await poll(store.db, discord); await poll(store.db, discord, NOW + 1);
  assert.equal(await store.one("SELECT * FROM outbox WHERE kind='bubble'"), null);
  assert.equal((await store.one<{ n: number }>('SELECT COUNT(*) AS n FROM xp_events'))?.n, 1);
  await store.run('UPDATE featured SET active=0');
  discord.messages.push(message(106)); await poll(store.db, discord, NOW + 2);
  assert.equal(await store.one("SELECT * FROM outbox WHERE kind='bubble'"), null);
  await store.run('UPDATE featured SET active=1'); await store.run('UPDATE keywords SET blocked=1');
  discord.messages.push(message(107)); await poll(store.db, discord, NOW + 3);
  assert.equal(await store.one("SELECT * FROM outbox WHERE kind='bubble'"), null);
});
