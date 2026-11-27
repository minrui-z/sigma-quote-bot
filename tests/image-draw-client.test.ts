import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DiscordClient, DiscordError, type MessagePayload } from '../src/discord/client.ts';

type InternalNotification = MessagePayload & { notifyUserId?: string };
const response = (value: unknown, status = 200) => Response.json(value, { status });
function client(handler: (url: string, init?: RequestInit) => Promise<Response>): DiscordClient {
 return new DiscordClient('private-test-token', { fetcher: handler as typeof fetch });
}

test('guild member listing preserves full snowflake cursors and exposes guild member roles and bot flags', async () => {
 const calls: URL[] = [];
 const d = client(async (url, init) => {
  assert.equal(init?.method, 'GET'); assert.equal((init?.headers as Record<string, string>).Authorization, 'Bot private-test-token');
  calls.push(new URL(url));
  return response([{ user: { id: calls.length === 1 ? '18446744073709551614' : '18446744073709551615', bot: calls.length > 1 }, roles: ['role-id'] }]);
 });
 const page = await d.listGuildMembers('guild/id', { limit: 1000 });
 const next = await d.listGuildMembers('guild/id', { limit: 123, after: page[0]!.user!.id });
 assert.deepEqual(page, [{ user: { id: '18446744073709551614', bot: false }, roles: ['role-id'] }]);
 assert.equal(next[0]!.user!.bot, true);
 assert.equal(calls[0]!.pathname, '/api/v10/guilds/guild%2Fid/members');
 assert.equal(calls[0]!.searchParams.get('limit'), '1000'); assert.equal(calls[0]!.searchParams.has('after'), false);
 assert.equal(calls[1]!.searchParams.get('limit'), '123'); assert.equal(calls[1]!.searchParams.get('after'), '18446744073709551614');
 assert.equal(d.requestsUsed, 2);
});

test('guild member page limits default to 1000, clamp to 1–1000, round down and never send NaN', async () => {
 const limits: string[] = [];
 const d = client(async url => { limits.push(new URL(url).searchParams.get('limit')!); return response([]); });
 await d.listGuildMembers('20');
 for (const limit of [0, -10, 5.9, 1001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
  await d.listGuildMembers('20', { limit });
 }
 assert.deepEqual(limits, ['1000', '1', '1', '5', '1000', '1000', '1000', '1']);
});

test('member listing preserves retry deadlines and surfaces intent permission errors without leaking credentials', async () => {
 for (const status of [403, 429]) {
  let calls = 0;
  const d = client(async () => { calls++; return response({ code: status === 403 ? 50001 : undefined, retry_after: 2.25, message: 'private response text' }, status); });
  await assert.rejects(d.listGuildMembers('20'), error => {
   assert.ok(error instanceof DiscordError); assert.equal(error.status, status);
   if (status === 429) assert.equal(error.retryAfterMs, 2250);
   assert.doesNotMatch(error.message, /private-test-token|private response text/); return true;
  });
  assert.equal(calls, 1, 'the adapter must leave retries to the caller');
 }
});

test('member listing respects the invocation request allowance before making another network call', async () => {
 let calls = 0;
 const d = new DiscordClient('private-test-token', { maxRequests: 1, fetcher: (async () => { calls++; return response([]); }) as typeof fetch });
 await d.listGuildMembers('20');
 await assert.rejects(d.listGuildMembers('20', { after: '123' }), error => {
  assert.ok(error instanceof DiscordError); assert.equal(error.status, 503); assert.equal(error.retryAfterMs, 5000); return true;
 });
 assert.equal(calls, 1); assert.equal(d.requestsUsed, 1);
});

test('new ordinary messages can notify exactly one validated recipient and ignore external allowed_mentions overrides', async () => {
 let sent: Record<string, unknown> | undefined;
 const d = client(async (_url, init) => { sent = JSON.parse(String(init?.body)); return response({ id: 'message' }); });
 const payload: InternalNotification = {
  content: '<@123> 換你了。@everyone @here <@456> <@&789>', notifyUserId: '123', nonce: 'draw-1',
  allowed_mentions: { parse: ['everyone', 'users', 'roles'], users: ['123', '456'], roles: ['789'], replied_user: true },
 };
 await d.sendMessage('50', payload);
 assert.deepEqual(sent!.allowed_mentions, { parse: [], users: ['123'], replied_user: false });
 assert.equal(sent!.notifyUserId, undefined); assert.equal(sent!.enforce_nonce, true);
 assert.deepEqual(payload.allowed_mentions, { parse: ['everyone', 'users', 'roles'], users: ['123', '456'], roles: ['789'], replied_user: true });
});

test('recipient snowflake bounds are exact across the full unsigned 64-bit range', async () => {
 const sent: Array<Record<string, unknown>> = [];
 const d = client(async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return response({ id: 'message' }); });
 for (const id of ['1', '18446744073709551615']) await d.sendMessage('50', { content: `<@${id}>`, notifyUserId: id } as InternalNotification);
 assert.deepEqual(sent.map(payload => payload.allowed_mentions), [
  { parse: [], users: ['1'], replied_user: false }, { parse: [], users: ['18446744073709551615'], replied_user: false },
 ]);
});

test('invalid recipients, absent exact mentions and ordinary caller mention settings cannot trigger notifications', async () => {
 const sent: Array<Record<string, unknown>> = [];
 const d = client(async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return response({ id: 'message' }); });
 for (const id of ['', '0', '-1', '01', '123.0', '18446744073709551616', '999999999999999999999', 'everyone', '123> <@456']) {
  await d.sendMessage('50', { content: `<@${id}> @everyone <@456>`, notifyUserId: id,
   allowed_mentions: { parse: ['everyone', 'users'], users: ['456'] } } as InternalNotification);
 }
 for (const content of ['<@1234>', '<@!123>', '123', '@everyone <@456>', '']) {
  await d.sendMessage('50', { content, notifyUserId: '123', allowed_mentions: { parse: ['everyone'], users: ['456'] } } as InternalNotification);
 }
 await d.sendMessage('50', { content: '<@123> @everyone <@456>', allowed_mentions: { parse: ['everyone', 'users'] } });
 assert.ok(sent.every(payload => JSON.stringify(payload.allowed_mentions) === JSON.stringify({ parse: [], replied_user: false })));
 assert.ok(sent.every(payload => payload.notifyUserId === undefined));
});

test('editing channel and interaction messages never enables notifications even with a valid internal recipient', async () => {
 const sent: Array<{method: string; payload: Record<string, unknown>}> = [];
 const d = client(async (_url, init) => { sent.push({ method: init!.method!, payload: JSON.parse(String(init?.body)) }); return response({ id: 'message' }); });
 const payload: InternalNotification = { content: '<@123> @everyone', notifyUserId: '123', allowed_mentions: { parse: ['everyone'], users: ['123'] } };
 await d.editMessage('50', 'message', payload); await d.editOriginalInteraction('10', 'interaction-token', payload);
 assert.equal(sent.length, 2);
 assert.ok(sent.every(request => request.method === 'PATCH'));
 assert.ok(sent.every(request => JSON.stringify(request.payload.allowed_mentions) === JSON.stringify({ parse: [], replied_user: false })));
 assert.ok(sent.every(request => request.payload.notifyUserId === undefined));
});

test('multipart JSON strips internal notification fields while retaining a one-user notification only for creates', async () => {
 const sent: Array<Record<string, unknown>> = [];
 const d = client(async (_url, init) => {
  assert.ok(init?.body instanceof FormData);
  const form = init.body; sent.push(JSON.parse(String(form.get('payload_json'))));
  assert.ok(form.get('files[0]') instanceof Blob); return response({ id: 'message' });
 });
 const payload: InternalNotification = { content: '<@123> @everyone <@456>', notifyUserId: '123', postId: 'post', sourceAttachmentIds: ['attachment'],
  files: [{ filename: 'image.png', data: new Uint8Array([1, 2, 3]), contentType: 'image/png' }] };
 await d.sendMessage('50', payload); await d.editMessage('50', 'message', payload); await d.editOriginalInteraction('10', 'interaction-token', payload);
 assert.deepEqual(sent[0]!.allowed_mentions, { parse: [], users: ['123'], replied_user: false });
 for (const payload of sent.slice(1)) assert.deepEqual(payload.allowed_mentions, { parse: [], replied_user: false });
 for (const payload of sent) for (const field of ['notifyUserId', 'postId', 'sourceAttachmentIds', 'files']) assert.equal(payload[field], undefined);
});
