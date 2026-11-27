import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DiscordClient, DiscordError, type DiscordMessage, type MessagePayload } from '../src/discord/client.ts';
import { attachmentManifest } from '../src/discord/media.ts';
import { handleInteraction, type SigmaInteraction } from '../src/interactions.ts';
import { deliverDrawResponse, recordDrawResponse, recoverDrawResponses, type DrawResponse } from '../src/draw-responses.ts';
import { dispatch, jobNonce } from '../src/outbox.ts';
import { dayKey, weekKey } from '../src/domain/time.ts';
import { Store } from '../src/store.ts';
import type { Env } from '../src/types.ts';
import { createTestStore } from './helpers/d1.ts';

const NOW = Date.parse('2026-09-23T12:00:00Z');
function context(t: TestContext) {
  const store = createTestStore();
  t.after(() => store.db.close());
  const env: Env = {
    DB: store.db, TASKS: { run: async () => {} }, DISCORD_APPLICATION_ID: '10', DISCORD_GUILD_ID: '20',
    DISCORD_PUBLIC_KEY: '', DISCORD_BOT_TOKEN: 'test-bot-secret',
  };
  const discord = new DiscordClient('test', { fetcher: (async () => { throw new Error('Unexpected network'); }) as typeof fetch });
  return { store, env, discord };
}
function request(id = '100'): SigmaInteraction {
  return { id, channel_id: '50', guild_id: '20', member: { user: { id: '30' }, permissions: '0' },
    data: { name: 'sig', options: [{ name: '抽籤' }] } };
}
async function seed(store: Store, id = 'A') {
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status)
    VALUES (?,'example_author',?,?,'post',?,'baseline')`, [id, `西格馬貼文${id}`, `https://example.org/@example_author/post/${id}`, NOW]);
  // Keep legacy IDs in this compatibility suite so its first-appearance tests
  // still exercise the legacy trigger, while the new pool requires collection.
  await store.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES (?,'20','50',?,'30','member',?,?,0,1)`, [id, `source-${id}`, NOW, NOW]);
}
function message(payload: MessagePayload, interactionId = '100', id = '900', at = NOW + 100): DiscordMessage {
  return { id, channel_id: '50', author: { id: '10', bot: true }, content: payload.content ?? '',
    timestamp: new Date(at).toISOString(), edited_timestamp: null, interaction_metadata: { id: interactionId, type: 2 } };
}
function mock(overrides: Partial<DiscordClient>): DiscordClient { return overrides as DiscordClient; }
async function reserve(store: Store, env: Env, discord: DiscordClient, id = '100', now = NOW) {
  const payload = await handleInteraction(request(id), env, store, discord, now);
  const intent = await store.one<DrawResponse>('SELECT * FROM draw_responses WHERE interaction_id=?', [id]);
  assert.ok(intent);
  return { payload, intent };
}

test('draw intents commit with their cycle and concurrent replays reuse one selected post', async t => {
  const { store, env, discord } = context(t);
  await seed(store, 'A'); await seed(store, 'B'); await seed(store, 'C');
  const results = await Promise.all(Array.from({ length: 6 }, () => handleInteraction(request(), env, new Store(store.db), discord, NOW)));
  assert.equal(new Set(results.map(result => result.postId)).size, 1);
  assert.equal((await store.all('SELECT * FROM draw_responses')).length, 1);
  assert.equal((await store.all('SELECT * FROM draw_history')).length, 1);
  const second = await handleInteraction(request('101'), env, store, discord, NOW + 1);
  assert.notEqual(second.postId, results[0]!.postId);
  const retry = await handleInteraction(request(), env, new Store(store.db), discord, NOW + 2);
  assert.equal(retry.postId, results[0]!.postId);
  assert.equal((await store.all('SELECT * FROM draw_history')).length, 2);
  assert.doesNotMatch(JSON.stringify(await store.all('SELECT * FROM draw_responses')), /secret|token/);
});

test('failed intent persistence never consumes a draw', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  store.db.sqlite.exec("CREATE TRIGGER fail_intent BEFORE INSERT ON draw_responses BEGIN SELECT RAISE(ABORT,'intent failure'); END;");
  await assert.rejects(handleInteraction(request(), env, store, discord, NOW), /intent failure/);
  assert.equal(await store.one('SELECT * FROM draw_history'), null);
  assert.equal((await store.settings()).draw_last_post_id, undefined);
});

test('actual workerd D1 atomically saves one intent per interaction while advancing shared draw cycles', async t => {
  const { store, env, discord } = context(t);
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: 'export default { fetch() { return new Response("local draw response test"); } };',
    compatibilityDate: '2026-09-21', cf: false, d1Databases: ['DB'],
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = await store.all<{ sql: string }>(`SELECT sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name`);
  await db.batch(schema.map(row => db.prepare(row.sql)));
  const d1 = db as unknown as D1Database;
  const actual = new Store(d1, 1000);
  const actualEnv = { ...env, DB: d1 };
  for (const id of ['A', 'B', 'C']) await seed(actual, id);
  const same = await Promise.all(Array.from({ length: 6 }, () => handleInteraction(request(), actualEnv, new Store(d1), discord, NOW)));
  assert.equal(new Set(same.map(result => result.postId)).size, 1);
  assert.equal((await actual.all('SELECT * FROM draw_responses')).length, 1);
  assert.equal((await actual.all('SELECT * FROM draw_history')).length, 1);
  await Promise.all(Array.from({ length: 6 }, (_, i) => handleInteraction(request(String(200 + i)), actualEnv, new Store(d1), discord, NOW + i)));
  assert.deepEqual(await actual.all('SELECT cycle,COUNT(*) AS total,COUNT(DISTINCT post_id) AS unique_posts FROM draw_responses GROUP BY cycle ORDER BY cycle'), [
    { cycle: 1, total: 3, unique_posts: 3 }, { cycle: 2, total: 3, unique_posts: 3 }, { cycle: 3, total: 1, unique_posts: 1 },
  ]);
  const intent = (await actual.one<DrawResponse>("SELECT * FROM draw_responses WHERE interaction_id='100'"))!;
  await recordDrawResponse(actual, intent, message(same[0]!));
  assert.deepEqual(await actual.one('SELECT post_id,message_id,status FROM draw_responses WHERE interaction_id=?', ['100']), { post_id: same[0]!.postId, message_id: '900', status: 'sent' });
  assert.equal((await actual.all('SELECT * FROM post_messages')).length, 1);
});

test('successful deferred reply records its public identity and never sends internal post IDs', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  const { payload, intent } = await reserve(store, env, discord);
  const methods: string[] = [];
  const client = new DiscordClient('test-bot-secret', { fetcher: (async (_url: string, init?: RequestInit) => {
    methods.push(init!.method!);
    const body = JSON.parse(String(init!.body));
    assert.equal(body.postId, undefined);
    assert.equal(body.content, payload.content);
    assert.equal(new Headers(init!.headers).has('Authorization'), false);
    assert.ok(await store.one('SELECT post_id FROM draw_responses WHERE interaction_id=?', ['100']));
    return Response.json(message(payload));
  }) as typeof fetch });
  await deliverDrawResponse(store, client, '10', 'test-interaction-secret', intent, payload);
  assert.deepEqual(methods, ['PATCH']);
  assert.deepEqual(await store.one('SELECT message_id,post_id,channel_id,kind FROM post_messages'), { message_id: '900', post_id: 'A', channel_id: '50', kind: 'draw' });
  assert.deepEqual(await store.one('SELECT message_id,status FROM draw_responses'), { message_id: '900', status: 'sent' });
  assert.equal((await store.post('A'))!.week, weekKey(NOW));
  assert.equal((await store.post('A'))!.message_id, null);
});

test('an unclear PATCH is recovered with GET original without changing the chosen post', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  const { payload, intent } = await reserve(store, env, discord);
  const methods: string[] = [];
  const client = new DiscordClient('test', { fetcher: (async (_url: string, init?: RequestInit) => {
    methods.push(init!.method!);
    if (init!.method === 'PATCH') throw new Error('simulated transport timeout after send');
    assert.equal(new Headers(init!.headers).has('Authorization'), false);
    return Response.json(message(payload));
  }) as typeof fetch });
  await deliverDrawResponse(store, client, '10', 'temporary-token', intent, payload);
  assert.deepEqual(methods, ['PATCH', 'GET']);
  assert.equal((await store.one<{ status: string }>('SELECT status FROM draw_responses'))!.status, 'sent');
  assert.equal((await store.all('SELECT * FROM draw_history')).length, 1);
});

test('mapping failure preserves the successful message and a later Bot history read repairs it', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  const { payload, intent } = await reserve(store, env, discord);
  let edits = 0;
  store.db.sqlite.exec("CREATE TRIGGER fail_mapping BEFORE INSERT ON post_messages BEGIN SELECT RAISE(ABORT,'mapping failure'); END;");
  const client = mock({
    async editOriginalInteraction() { edits++; return message(payload); },
    async getOriginalInteraction() { return message(payload); },
    async getMe() { return { id: '10', bot: true }; },
    async getMessages() { return [message(payload)]; },
  });
  await deliverDrawResponse(store, client, '10', 'temporary-token', intent, payload);
  assert.equal(edits, 1, 'must not replace the successful post with an error response');
  assert.equal((await store.one<{ status: string }>('SELECT status FROM draw_responses'))!.status, 'pending');
  assert.equal(await store.one('SELECT * FROM post_messages'), null);
  store.db.sqlite.exec('DROP TRIGGER fail_mapping');
  await recoverDrawResponses(new Store(store.db), client, NOW + 20 * 60_000);
  assert.equal((await store.one<{ status: string }>('SELECT status FROM draw_responses'))!.status, 'sent');
  assert.equal((await store.all('SELECT * FROM post_messages')).length, 1);
  assert.equal(edits, 1);
});

test('history recovery persists pagination and uses interaction metadata rather than matching text alone', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  const { payload } = await reserve(store, env, discord);
  const requests: Array<{ before?: string }> = [];
  const page = Array.from({ length: 100 }, (_, index) => message(payload, 'wrong-interaction', String(1000 - index), NOW + 200));
  const client = mock({
    async getMe() { return { id: '10', bot: true }; },
    async getMessages(_channel, options = {}) {
      requests.push(options);
      return options.before ? [message(payload)] : page;
    },
  });
  await recoverDrawResponses(new Store(store.db), client, NOW + 1000);
  assert.deepEqual(await store.one('SELECT scan_before,status FROM draw_responses'), { scan_before: '901', status: 'pending' });
  assert.equal(await store.one('SELECT * FROM post_messages'), null);
  await recoverDrawResponses(new Store(store.db), client, NOW + 2000);
  assert.deepEqual(requests.map(item => item.before), [undefined, '901']);
  assert.equal((await store.one<{ status: string }>('SELECT status FROM draw_responses'))!.status, 'sent');
});

test('history recovery rejects user copies and loading placeholders and leaves recent intents pending', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  const { payload } = await reserve(store, env, discord);
  const client = mock({
    async getMe() { return { id: '10', bot: true }; },
    async getMessages() { return [
      { ...message(payload), author: { id: 'other', bot: true } },
      { ...message(payload), flags: 128 },
      { ...message(payload), interaction_metadata: undefined },
    ]; },
  });
  await recoverDrawResponses(store, client, NOW + 1000);
  assert.equal((await store.one<{ status: string }>('SELECT status FROM draw_responses'))!.status, 'pending');
  assert.equal(await store.one('SELECT * FROM post_messages'), null);
  await recoverDrawResponses(store, client, NOW + 16 * 60_000);
  assert.equal((await store.one<{ status: string }>('SELECT status FROM draw_responses'))!.status, 'unresolved');
});

test('failed history reads retain the durable recovery cursor', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  await reserve(store, env, discord);
  await store.run("UPDATE draw_responses SET scan_before='901'");
  const client = mock({
    async getMe() { return { id: '10', bot: true }; },
    async getMessages() { throw new DiscordError('temporarily unavailable', 503); },
  });
  await assert.rejects(recoverDrawResponses(store, client, NOW + 1000), /temporarily/);
  assert.deepEqual(await store.one('SELECT scan_before,status FROM draw_responses'), { scan_before: '901', status: 'pending' });
});

test('a rate-limited attachment check keeps its history page and lets later draws recover', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  await reserve(store, env, discord);
  const next = await reserve(store, env, discord, '101', NOW + 1);
  const file = { filename: 'one.png', contentType: 'image/png', data: Uint8Array.of(1, 2, 3) };
  const manifest = await attachmentManifest({ files: [file] });
  await store.run(`UPDATE draw_responses SET scan_before='901',expected_ready=1,expected_content='',expected_attachments=?
    WHERE interaction_id='100'`, [JSON.stringify(manifest)]);
  const original = message({});
  original.attachments = [{ id: '44', filename: file.filename, size: 3, url: 'https://cdn.discordapp.com/attachments/50/44/one.png' }];
  const retryMs = 7 * 60_000;
  let downloads = 0;
  const cursors: (string | undefined)[] = [];
  const client = mock({
    async getMe() { return { id: '10' }; },
    async getMessages(_channel, options = {}) {
      cursors.push(options.before);
      return options.before ? [original] : [message(next.payload, '101', '902')];
    },
    async downloadAttachment() {
      if (!downloads++) throw new DiscordError('CDN limited', 429, retryMs, undefined,
        { isBotGlobal: false, retryAfterMs: retryMs, recorded: true });
      return file;
    },
  });
  const at = NOW + 1000;
  await assert.rejects(recoverDrawResponses(store, client, at), /CDN limited/);
  assert.deepEqual(await store.one("SELECT status,scan_before,retry_at FROM draw_responses WHERE interaction_id='100'"),
    { status: 'pending', scan_before: '901', retry_at: at + retryMs });
  await recoverDrawResponses(store, client, at + 60_000);
  assert.deepEqual(await store.one("SELECT status,message_id FROM draw_responses WHERE interaction_id='101'"), { status: 'sent', message_id: '902' });
  await recoverDrawResponses(store, client, at + retryMs);
  assert.deepEqual(await store.one("SELECT status,message_id FROM draw_responses WHERE interaction_id='100'"), { status: 'sent', message_id: '900' });
  assert.deepEqual(cursors, ['901', undefined, '901']);
  assert.equal(downloads, 2);
});

test('all outbox copies are mapped and a later original post preserves the first draw week', async t => {
  const { store, env, discord } = context(t);
  await seed(store);
  const earlier = NOW - 7 * 86_400_000;
  const { payload, intent } = await reserve(store, env, discord, '100', earlier);
  await recordDrawResponse(store, intent, message(payload, '100', '900', earlier + 100));
  await store.run("UPDATE posts SET status='pending' WHERE id='A'");
  await store.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('A',?,1,?)", [weekKey(earlier), earlier]);
  for (const kind of ['post', 'weekly', 'daily', 'bubble']) {
    await store.enqueue(`${kind}:A`, kind, '50', { postId: 'A', day: dayKey(NOW), replyTo: 'original-chat' }, NOW);
  }
  let count = 0;
  const client = mock({ async sendMessage(_channel, sent) {
    const result = message(sent, 'unused', String(1000 + count++), NOW);
    delete result.interaction_metadata;
    return result;
  } });
  await dispatch(new Store(store.db), client, env, {}, NOW);
  await dispatch(new Store(store.db), client, env, {}, NOW);
  assert.deepEqual((await store.all<{ kind: string }>('SELECT kind FROM post_messages ORDER BY kind')).map(row => row.kind), ['bubble', 'daily', 'draw', 'post', 'weekly']);
  assert.equal((await store.post('A'))!.week, weekKey(earlier));
  assert.equal((await store.post('A'))!.delivered_at, earlier + 100);
  assert.deepEqual(await store.one("SELECT sent_at FROM post_messages WHERE kind='post'"), { sent_at: NOW });
});

test('reconciled outbox copies gain the same mapping without resending', async t => {
  const { store, env } = context(t);
  await seed(store);
  await store.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('A',?,1,?)", [weekKey(NOW), NOW]);
  await store.enqueue('weekly:A', 'weekly', '50', { postId: 'A' }, NOW);
  await store.run("UPDATE outbox SET status='uncertain',attempted_at=?", [NOW]);
  const existing = message({ content: '西格馬貼文A' });
  delete existing.interaction_metadata;
  existing.nonce = await jobNonce('weekly:A');
  const client = mock({
    async getMessages() { return [existing]; },
    async sendMessage() { throw new Error('Must not send a duplicate'); },
  });
  await dispatch(store, client, env, { bot_id: '10' }, NOW);
  assert.deepEqual(await store.one('SELECT message_id,kind FROM post_messages'), { message_id: '900', kind: 'weekly' });
  assert.equal((await store.one<{ status: string }>('SELECT status FROM outbox'))!.status, 'sent');
});
