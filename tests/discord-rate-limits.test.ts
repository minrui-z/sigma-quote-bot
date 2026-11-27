import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DiscordClient, DiscordError } from '../src/discord/client.ts';
import { discordRateLimits, discordRetryDelay } from '../src/discord/rate-limits.ts';
import { Store } from '../src/store.ts';
import { createTestStore } from './helpers/d1.ts';

const start = Date.parse('2026-11-27T12:00:00Z');
function limited(promise: Promise<unknown>, global: boolean, delay: number, recorded = true) {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof DiscordError);
    assert.equal(error.status, 429);
    assert.equal(error.isGlobalRateLimit, global);
    assert.equal(error.retryAfterMs, delay);
    assert.equal(error.rateLimitRecorded, recorded);
    return true;
  });
}
function limitResponse(headers: Record<string, string>, body: Record<string, unknown> = {}) {
  return Response.json(body, { status: 429, headers });
}

test('a shared bucket is limited by major resource, including known route aliases across invocations', async t => {
  const store = createTestStore();
  t.after(() => store.db.close());
  let now = start;
  const headers = { 'X-RateLimit-Bucket': 'messages-test', 'X-RateLimit-Scope': 'shared' };
  let calls = 0;
  const first = new DiscordClient('bot', {
    rateLimits: discordRateLimits(store, {}, () => now),
    fetcher: async () => ++calls === 1 ? Response.json({}, { headers }) : limitResponse(headers, { retry_after: 61.5 }),
  });
  await first.getMessage('1', '5');
  assert.equal(store.queries, 0);
  await limited(first.getMessages('1', { before: '90' }), false, 61500);
  assert.equal(store.queries, 1);
  const settings = await store.settings();
  assert.equal(settings.discord_retry_at, undefined);
  assert.equal(typeof settings.discord_route_retry, 'string');

  const cold = new Store(new Proxy(store.db, {}));
  const second = new DiscordClient('bot', { rateLimits: discordRateLimits(cold, settings, () => now), fetcher: async () => Response.json([]) });
  now += 60000;
  await limited(second.getMessages('1', { after: '100' }), false, 1500);
  await limited(second.getMessage('1', '5000'), false, 1500);
  assert.equal(second.requestsUsed, 0);
  await second.getMessages('2');
  await second.getRoles('1');
  await second.sendMessage('1', { content: 'ok' });
  now += 1500;
  await second.getMessages('1');
  assert.equal(second.requestsUsed, 4);
});

test('explicit global markers and ambiguous bot 429s preserve global protection, outside interaction webhooks', async t => {
  for (const [headers, body] of [
    [{}, {}], [{ 'X-RateLimit-Scope': 'global' }, { global: false }], [{ 'X-RateLimit-Global': 'true' }, {}], [{}, { global: true }],
  ] as [Record<string, string>, Record<string, unknown>][]) {
    const store = createTestStore();
    t.after(() => store.db.close());
    const client = new DiscordClient('bot', { rateLimits: discordRateLimits(store, {}, () => start),
      fetcher: async input => String(input).includes('/webhooks/') ? Response.json({}) : limitResponse({ ...headers, 'Retry-After': '3' }, body) });
    await limited(client.getMessages('1'), true, 3000);
    await limited(client.getMember('10', '20'), true, 3000);
    await client.getOriginalInteraction('app', 'never-saved');
    assert.equal(client.requestsUsed, 2);
    assert.equal((await store.settings()).discord_retry_at, String(start + 3000));
  }
  assert.equal(new DiscordError('legacy', 429, 2000).isGlobalRateLimit, true);
  assert.equal(new DiscordError('legacy', 429).rateLimitRecorded, false);
});

test('per-token webhook, unauthenticated global and CDN limits leave the bot token usable', async t => {
  const store = createTestStore();
  t.after(() => store.db.close());
  const secret = 'webhook-secret-123';
  let mode = 'token';
  const client = new DiscordClient('bot', { rateLimits: discordRateLimits(store, {}, () => start), fetcher: async input => {
    const url = String(input);
    if (url.includes(secret)) return limitResponse({ 'X-RateLimit-Scope': 'user' }, { retry_after: 1.25 });
    if (mode === 'anonymous' && url.includes('/webhooks/')) return limitResponse({}, { global: true, retry_after: 9 });
    if (url.startsWith('https://cdn.discordapp.com')) return limitResponse({ 'Retry-After': '4' });
    return Response.json({});
  } });
  await limited(client.getOriginalInteraction('app', secret), false, 1250);
  await limited(client.getOriginalInteraction('app', secret), false, 1250);
  await client.getOriginalInteraction('app', 'other-token');
  assert.equal(client.requestsUsed, 2);
  mode = 'anonymous';
  await limited(client.getOriginalInteraction('app', 'another-token'), false, 9000);
  await limited(client.editOriginalInteraction('app', 'different-token', { content: 'ok' }), false, 9000);
  await limited(client.downloadAttachment('https://cdn.discordapp.com/attachments/1/2/a.png?ex=cdn-secret'), false, 4000);
  await limited(client.downloadAttachment('https://cdn.discordapp.com/attachments/3/4/b.png'), false, 4000);
  await client.getMe();
  assert.equal(client.requestsUsed, 5);
  const settings = await store.settings();
  assert.equal(settings.discord_retry_at, undefined);
  assert.doesNotMatch(settings.discord_route_retry!, /webhook-secret|cdn-secret|another-token|different-token|other-token/);
});

test('already running jobs on the same binding see new bot pauses before their next request', async t => {
  const store = createTestStore();
  t.after(() => store.db.close());
  const one = new DiscordClient('bot', { rateLimits: discordRateLimits(store, {}, () => start),
    fetcher: async () => limitResponse({}, { global: true, retry_after: 30 }) });
  const another = new DiscordClient('bot', { rateLimits: discordRateLimits(new Store(store.db), {}, () => start),
    fetcher: async () => Response.json({}) });
  await another.getMe();
  await limited(one.getMessages('7'), true, 30000);
  await limited(another.getMember('1', '3'), true, 30000);
  assert.equal(another.requestsUsed, 1);
});

test('stale concurrent snapshots merge independent route deadlines, keep the longer pause and prune expired keys', async t => {
  const store = createTestStore();
  t.after(() => store.db.close());
  let now = start;
  const staleClient = (seconds: number) => new DiscordClient('bot', {
    // A separate binding identity simulates another isolate with the same D1 database.
    rateLimits: discordRateLimits(new Store(new Proxy(store.db, {})), {}, () => now),
    fetcher: async () => limitResponse({}, { global: false, retry_after: seconds }),
  });
  await Promise.all([
    limited(staleClient(5).getReactionUsers('111', '2', 'x', 0), false, 5000),
    limited(staleClient(10).getReactionUsers('222', '3', 'y', 1), false, 10000),
  ]);
  await limited(staleClient(2).getReactionUsers('111', '4', 'z', 0), false, 2000);
  const next = new DiscordClient('bot', { rateLimits: discordRateLimits(store, undefined, () => now), fetcher: async () => Response.json([]) });
  const before = store.queries;
  await limited(next.getReactionUsers('111', '8', 'any', 1), false, 5000);
  await limited(next.getReactionUsers('222', '8', 'any', 0), false, 10000);
  await next.getReactionUsers('333', '8', 'any', 1);
  assert.equal(store.queries, before + 1, 'one primary-key lookup for all calls');
  now += 5000;
  await limited(staleClient(3).getReactionUsers('333', '9', 'z', 0), false, 3000);
  const active = (await store.settings()).discord_route_retry!;
  assert.doesNotMatch(active, /channels\/111/);
  assert.match(active, /channels\/222/);
  assert.match(active, /channels\/333/);
});

test('successful exhausted responses avoid another same-window call and cost no D1 writes; one emergency write is bounded', async t => {
  const store = createTestStore(0);
  t.after(() => store.db.close());
  let now = start;
  let calls = 0;
  const client = new DiscordClient('bot', { rateLimits: discordRateLimits(store, {}, () => now), fetcher: async () => {
    if (++calls === 1) return new Response(null, { status: 204, headers: {
      'X-RateLimit-Bucket': 'member-role', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '0.75',
    } });
    return limitResponse({ 'X-RateLimit-Scope': 'user', 'Retry-After': '2' });
  } });
  await client.addRole('1', '2', '3');
  await limited(client.addRole('1', '4', '5'), false, 750, false);
  assert.equal(store.db.sqlite.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'discord%retry%'").get()!.n, 0);
  now += 750;
  await limited(client.addRole('1', '4', '5'), false, 2000);
  await limited(client.addRole('2', '4', '5'), false, 2000, false);
  assert.equal(calls, 3);
  assert.equal(store.queries, 0);
  assert.doesNotMatch(String(store.db.sqlite.prepare("SELECT value FROM settings WHERE key='discord_route_retry'").get()!.value), /guilds\/2/);
});

test('retry hints support fractional seconds, absolute retry dates and missing or malformed headers', () => {
  assert.equal(discordRetryDelay(new Headers({ 'Retry-After': '3' }), 2.75, start, true), 3000);
  assert.equal(discordRetryDelay(new Headers({ 'Retry-After': new Date(start + 9000).toUTCString() }), undefined, start, true), 9000);
  assert.equal(discordRetryDelay(new Headers({ 'Retry-After': 'bad', 'X-RateLimit-Reset-After': '3.5' }), 'bad', start, true), 3500);
  assert.equal(discordRetryDelay(new Headers({ 'X-RateLimit-Reset': String((start + 6500) / 1000) }), undefined, start, true), 6500);
  assert.equal(discordRetryDelay(new Headers(), undefined, start, true), 1000);
});
