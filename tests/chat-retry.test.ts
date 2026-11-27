import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createTestStore } from './helpers/d1.ts';
import { runTask } from '../src/tasks.ts';
import type { Env } from '../src/types.ts';

type TestStore = ReturnType<typeof createTestStore>;
const START = Date.parse('2026-09-21T23:58:00Z');
interface RetryState {
  failure_count: number;
  failure_since: number | null;
  next_retry_at: number;
  last_success_at: number | null;
  last_error: string | null;
}
async function setup(t: TestContext): Promise<{ store: TestStore; env: Env }> {
  const store = createTestStore();
  t.after(() => store.db.close());
  await store.run("INSERT INTO chat_channels(channel_id,cursor) VALUES ('1','100'),('2','200')");
  await store.set('admin_channel', '50');
  const env: Env = { DB: store.db, DISCORD_BOT_TOKEN: 'test-only', DISCORD_GUILD_ID: '10',
    DISCORD_APPLICATION_ID: '20', DISCORD_PUBLIC_KEY: '', TASKS: { async run() {} } };
  return { store, env };
}
function mockFetch(t: TestContext, fetcher: typeof fetch): void {
  const previous = globalThis.fetch;
  globalThis.fetch = fetcher;
  t.after(() => { globalThis.fetch = previous; });
}
function state(store: TestStore, id = '1') {
  return store.one<RetryState>('SELECT failure_count,failure_since,next_retry_at,last_success_at,last_error FROM chat_channels WHERE channel_id=?', [id]);
}
function notices(store: TestStore) {
  return store.all<{ id: string; status: string }>("SELECT id,status FROM outbox WHERE kind='notice' ORDER BY id");
}
function chatMessage(id: string, channelId: string, at: number) {
  return { id, channel_id: channelId, author: { id: 'member', bot: false },
    content: '西格馬', timestamp: new Date(at).toISOString(), edited_timestamp: null, type: 0 };
}

test('an empty chat minute writes just its channel lease pair and success heartbeat', async t=>{
 const {store,env}=await setup(t);
 mockFetch(t,async()=>Response.json([]));
 const before=Number(store.db.sqlite.prepare('SELECT total_changes() n').get()!.n);
 await runTask('chat',env,START,'1');
 const after=Number(store.db.sqlite.prepare('SELECT total_changes() n').get()!.n);
 assert.equal(after-before,3);
 assert.deepEqual(await store.one("SELECT last_polled_at,last_success_at,cursor,scan_complete FROM chat_channels WHERE channel_id='1'"),
  {last_polled_at:START,last_success_at:START,cursor:'100',scan_complete:1});
});

test('chat 5xx retries persist per channel with bounded backoff and one notice across UTC midnight', async t => {
  const { store, env } = await setup(t);
  let calls = 0;
  const statuses = [503, 502, 504, 500, 503];
  mockFetch(t, async () => {
    const status = statuses[calls++];
    assert.ok(status, 'only scheduled retry attempts should call Discord');
    return Response.json({ message: 'temporarily unavailable' }, { status,
      ...(calls === 5 ? { headers: { 'Retry-After': '600' } } : {}) });
  });
  await runTask('chat', env, START, '1');
  assert.equal((await notices(store)).length, 0, 'one transient failure must not notify');
  const { last_error: firstError, ...firstState } = (await state(store))!;
  assert.deepEqual(firstState, { failure_count: 1, failure_since: START, next_retry_at: START + 60000, last_success_at: null });
  assert.match(firstError!, /503/);
  await runTask('chat', env, START + 30000, '1');
  assert.equal(calls, 1);
  assert.match((await state(store))!.last_error!, /503/, 'skipping a delayed channel must retain its last error');
  await runTask('chat', env, START + 60000, '1');
  assert.equal((await state(store))!.next_retry_at, START + 180000);
  assert.equal((await notices(store)).length, 0);
  await runTask('chat', env, START + 120000, '1');
  assert.equal(calls, 2);
  await runTask('chat', env, START + 180000, '1');
  assert.deepEqual(await notices(store), [{ id: `notice:chat-unavailable:1:${START}`, status: 'suppressed' }]);
  assert.equal((await state(store))!.next_retry_at, START + 420000);
  await runTask('chat', env, START + 420000, '1');
  assert.equal((await state(store))!.next_retry_at, START + 720000, 'ordinary backoff caps at five minutes');
  await runTask('chat', env, START + 720000, '1');
  assert.equal((await state(store))!.next_retry_at, START + 1320000, 'a longer server retry hint takes precedence');
  assert.equal((await state(store))!.failure_count, 5);
  assert.equal((await notices(store)).length, 1, 'one outage is one notice even after UTC date changes');
  assert.equal((await store.settings()).discord_retry_at, undefined, 'a channel 5xx must not stop other Discord work');
  assert.equal((await store.all('SELECT * FROM locks')).length, 0);
});

test('a delayed channel preserves partial cursor and XP while another channel continues normally', async t => {
  const { store, env } = await setup(t);
  await store.run("INSERT INTO chat_pending(channel_id,message_id) VALUES ('1','101'),('1','102')");
  let fail = true;
  const calls: string[] = [];
  mockFetch(t, async input => {
    const url = new URL(String(input)); calls.push(url.pathname);
    if (url.pathname === '/api/v10/channels/1/messages/101') return Response.json(chatMessage('101', '1', START - 1000));
    if (url.pathname === '/api/v10/channels/1/messages/102') {
      return fail ? Response.json({ message: 'temporary failure' }, { status: 503 }) : Response.json(chatMessage('102', '1', START));
    }
    if (url.pathname === '/api/v10/channels/1/messages') return Response.json([]);
    if (url.pathname === '/api/v10/channels/2/messages') return Response.json([]);
    throw Error(`Unexpected local test route ${url.pathname}`);
  });
  await runTask('chat', env, START, '1');
  assert.deepEqual(await store.one("SELECT cursor FROM chat_channels WHERE channel_id='1'"), { cursor: '101' });
  assert.deepEqual(await store.all('SELECT message_id FROM chat_pending'), [{ message_id: '102' }]);
  assert.deepEqual(await store.one("SELECT xp FROM members WHERE user_id='member'"), { xp: 5 });
  const callsAfterFailure = calls.length;
  await runTask('chat', env, START + 30000, '1');
  assert.equal(calls.length, callsAfterFailure, 'durable delay must work across fresh runTask/Store instances');
  await runTask('chat', env, START + 30000, '2');
  assert.equal(calls.length, callsAfterFailure + 1, 'the second channel must remain readable');
  assert.equal((await state(store, '2'))!.last_success_at, START + 30000);
  fail = false;
  await runTask('chat', env, START + 60000, '1');
  assert.deepEqual(await state(store), { failure_count: 0, failure_since: null, next_retry_at: 0,
    last_success_at: START + 60000, last_error: null });
  assert.deepEqual(await store.one("SELECT cursor FROM chat_channels WHERE channel_id='1'"), { cursor: '102' });
  assert.equal((await store.all('SELECT * FROM chat_pending')).length, 0);
  assert.deepEqual(await store.one("SELECT xp FROM members WHERE user_id='member'"), { xp: 10 });
  await runTask('chat', env, START + 61000, '1');
  assert.equal((await store.all("SELECT * FROM xp_events WHERE kind='chat'")).length, 2);
  assert.deepEqual(await store.one("SELECT xp FROM members WHERE user_id='member'"), { xp: 10 });
  assert.equal((await notices(store)).length, 0);
});

test('recovery clears its outage and cancels only pending notices, preserving sent and uncertain deliveries', async t => {
  for (const previousStatus of ['pending', 'sent', 'uncertain'] as const) {
    await t.test(previousStatus, async child => {
      const { store, env } = await setup(child);
      let fail = true;
      mockFetch(child, async () => fail ? Response.json({}, { status: 503 }) : Response.json([]));
      for (const offset of [0, 60000, 180000]) await runTask('chat', env, START + offset, '1');
      const [notice] = await notices(store);
      assert.ok(notice);
      assert.equal(notice.id, `notice:chat-unavailable:1:${START}`);
      await store.run('UPDATE outbox SET status=? WHERE id=?', [previousStatus, notice.id]);
      fail = false;
      await runTask('chat', env, START + 420000, '1');
      assert.deepEqual(await state(store), { failure_count: 0, failure_since: null, next_retry_at: 0,
        last_success_at: START + 420000, last_error: null });
      assert.deepEqual(await notices(store), [{ id: notice.id, status: previousStatus === 'pending' ? 'cancelled' : previousStatus }]);
      fail = true;
      await runTask('chat', env, START + 480000, '1');
      assert.equal((await state(store))!.failure_since, START + 480000, 'a later outage starts a new episode');
      assert.equal((await state(store))!.failure_count, 1);
      assert.equal((await notices(store)).length, 1, 'new transient errors do not immediately add another notice');
    });
  }
});

test('429 still defers all Discord work and 403 remains immediately actionable', async t => {
  await t.test('429', async child => {
    const { store, env } = await setup(child);
    let calls = 0;
    mockFetch(child, async () => { calls++; return Response.json({ retry_after: 180 }, { status: 429 }); });
    await runTask('chat', env, START, '1');
    assert.equal((await store.settings()).discord_retry_at, String(START + 180000));
    await runTask('chat', env, START + 60000, '1');
    await runTask('chat', env, START + 60000, '2');
    assert.equal(calls, 1);
    assert.equal((await state(store))!.failure_count, 0, '429 is not a transient-server-failure episode');
  });
  await t.test('403', async child => {
    const { store, env } = await setup(child);
    mockFetch(child, async () => Response.json({ code: 50013 }, { status: 403 }));
    await runTask('chat', env, START, '1');
    assert.equal((await notices(store)).length, 1, 'permission failures still need immediate intervention');
    assert.ok((await notices(store))[0]!.id.startsWith('notice:task-chat:'));
    assert.equal((await store.settings()).discord_retry_at, undefined);
    assert.equal((await state(store))!.failure_count, 0);
    assert.equal((await state(store))!.next_retry_at, 0);
    assert.deepEqual(await store.one("SELECT cursor FROM chat_channels WHERE channel_id='1'"), { cursor: '100' });
  });
});
