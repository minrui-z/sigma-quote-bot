import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createTestStore } from './helpers/d1.ts';
import { handleInteraction, type SigmaInteraction } from '../src/interactions.ts';
import { dispatch } from '../src/outbox.ts';
import { recoverDrawResponses, registerDrawParts, type DrawResponse } from '../src/draw-responses.ts';
import { DiscordClient, DiscordError, type DiscordMessage, type MessagePayload } from '../src/discord/client.ts';
import { planQuoteMessages } from '../src/discord/media.ts';
import { Store } from '../src/store.ts';
import { weekKey } from '../src/domain/time.ts';
import type { Env } from '../src/types.ts';
import { createVoteRuns, finishVoteRun, scanVotes } from '../src/voting.ts';

const NOW = Date.parse('2026-10-19T01:00:00Z');
const BYTES = new Uint8Array([1, 2, 3, 4]);
const SETTINGS = { bot_id: '10', content_mode: 'discord_quotes_v1' };
const request = (id = '200'): SigmaInteraction => ({ id, channel_id: '50', guild_id: '20', member: { user: { id: '30' }, permissions: '0' }, data: { name: 'sig', options: [{ name: '抽籤' }] } });
type TestStore = ReturnType<typeof createTestStore>;
async function setup(t: TestContext, images = 1) {
  const store = createTestStore(); t.after(() => store.db.close());
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,delivered_at,week)
    VALUES ('discord:100','30','','https://discord.com/channels/20/50/100','quote',?,'posted',?,?)`, [NOW, NOW, weekKey(NOW)]);
  await store.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES ('discord:100','20','50','100','30','member',?,?,1,1)`, [NOW - 86_400_000, NOW]);
  await store.run(`INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES ('100','discord:100','50','source',?)`, [NOW - 86_400_000]);
  for (let index = 0; index < images; index++) await store.run(`INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position)
    VALUES ('discord:100',?,?,'image/png',?,?)`, [String(44 + index), `image-${index}.png`, images > 1 ? 13 * 1024 * 1024 : BYTES.length, index]);
  const env: Env = { DB: store.db, TASKS: { async run() {} }, DISCORD_BOT_TOKEN: 'private-bot-token', DISCORD_APPLICATION_ID: '10', DISCORD_PUBLIC_KEY: '', DISCORD_GUILD_ID: '20' };
  const transport = new Transport(images);
  return { store, env, transport };
}

/** Exercise the real REST/multipart client and its 14-request guard, including CDN reads. */
class Transport {
  sourceFailures = 0;
  sourceMissing = false;
  failAfterSend = false;
  failBeforeSend = false;
  posts = 0;
  messages: DiscordMessage[] = [];
  private uploads = new Map<string, Uint8Array>();
  constructor(private images: number) {}
  client(): DiscordClient {
    return new DiscordClient('private-bot-token', { maxRequests: 14, fetcher: (async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.hostname === 'cdn.discordapp.com') {
        assert.equal(new Headers(init?.headers).has('Authorization'), false);
        return new Response(new Uint8Array(this.uploads.get(parsed.href) ?? BYTES), { headers: { 'Content-Type': 'image/png', 'Content-Length': String(BYTES.length) } });
      }
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bot private-bot-token');
      if (parsed.pathname.endsWith('/users/@me')) return Response.json({ id: '10', bot: true });
      if (parsed.pathname.endsWith('/messages/100')) {
        if (this.sourceFailures > 0) { this.sourceFailures--; return Response.json({ message: 'temporary' }, { status: 503 }); }
        return Response.json({ id: '100', channel_id: '50', author: { id: '30' }, content: '', timestamp: new Date(NOW - 86_400_000).toISOString(), edited_timestamp: null,
          attachments: this.sourceMissing ? [] : Array.from({ length: this.images }, (_, index) => ({ id: String(44 + index), filename: `image-${index}.png`, content_type: 'image/png',
            size: this.images > 1 ? 13 * 1024 * 1024 : BYTES.length, url: `https://cdn.discordapp.com/attachments/50/${44 + index}/image-${index}.png?hm=temporary` })) });
      }
      if (init?.method === 'POST' && parsed.pathname.endsWith('/messages')) {
        this.posts++;
        if (this.failBeforeSend) { this.failBeforeSend = false; throw new Error('network before POST'); }
        const form = init.body;
        assert.ok(form instanceof FormData);
        const body = JSON.parse(String(form.get('payload_json'))) as MessagePayload;
        const id = String(900 + this.messages.length);
        const attachments: NonNullable<DiscordMessage['attachments']> = [];
        for (let index = 0; form.has(`files[${index}]`); index++) {
          const file = form.get(`files[${index}]`) as File;
          const bytes = new Uint8Array(await file.arrayBuffer());
          const image = `https://cdn.discordapp.com/attachments/50/${id}/${file.name}`;
          this.uploads.set(image, bytes);
          attachments.push({ id: String(500 + index), filename: file.name, size: bytes.length, url: image });
        }
        const sent: DiscordMessage = { id, channel_id: '50', author: { id: '10', bot: true }, content: body.content ?? '', nonce: body.nonce,
          timestamp: new Date(NOW + 60_100 + this.messages.length).toISOString(), edited_timestamp: null, attachments };
        this.messages.push(sent);
        if (this.failAfterSend) { this.failAfterSend = false; throw new Error('network after POST'); }
        return Response.json(sent);
      }
      if (parsed.pathname.endsWith('/messages') && (!init?.method || init.method === 'GET')) {
        // Discord history may omit the nonce: verify bytes rather than depend on it.
        return Response.json(this.messages.slice().reverse().map(({ nonce: _nonce, ...message }) => message));
      }
      const id = parsed.pathname.match(/\/messages\/(\d+)$/u)?.[1];
      const message = this.messages.find(item => item.id === id);
      if (message) return Response.json(message);
      throw new Error(`Unexpected test route: ${parsed.pathname}`);
    }) as typeof fetch });
  }
}

async function reserve(store: TestStore, enqueue = true) {
  await store.run(`INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at) VALUES ('200','discord:100','50',?)`, [NOW]);
  if (enqueue) await store.enqueue('draw-retry:200', 'draw_retry', '50', { postId: 'discord:100', parentInteractionId: '200' }, NOW);
  return (await store.one<DrawResponse>("SELECT * FROM draw_responses WHERE interaction_id='200'"))!;
}
async function run(store: TestStore, env: Env, transport: Transport, now = NOW + 60_000) {
  const bounded = new Store(store.db, 32);
  const discord = transport.client();
  await dispatch(bounded, discord, env, { ...SETTINGS }, now);
  assert.ok(bounded.queries <= 32);
  assert.ok(discord.requestsUsed <= 14);
}

test('temporary interaction preparation queues the same quote and durable multipart retry completes within the free work budget', async t => {
  const { store, env, transport } = await setup(t, 2);
  transport.sourceFailures = 1;
  await assert.rejects(handleInteraction(request(), env, new Store(store.db, 32), transport.client(), NOW), DiscordError);
  assert.deepEqual(await store.one('SELECT post_id,status,expected_ready FROM draw_responses'), { post_id: 'discord:100', status: 'pending', expected_ready: 0 });
  assert.deepEqual(await store.one('SELECT post_id,cycle,receipt_id FROM draw_history'), { post_id: 'discord:100', cycle: 1, receipt_id: '200' });
  assert.deepEqual(await store.one("SELECT kind FROM outbox WHERE id='draw-retry:200'"), { kind: 'draw_retry' });
  await run(store, env, transport);
  assert.deepEqual(await store.one('SELECT message_id,status,expected_ready FROM draw_responses'), { message_id: '900', status: 'sent', expected_ready: 1 });
  await run(store, env, transport, NOW + 120_000);
  assert.equal(transport.posts, 2);
  assert.deepEqual(await store.all("SELECT message_id,post_id,kind FROM post_messages WHERE kind='draw' ORDER BY message_id"), [
    { message_id: '900', post_id: 'discord:100', kind: 'draw' }, { message_id: '901', post_id: 'discord:100', kind: 'draw' },
  ]);
  assert.deepEqual(await store.all('SELECT part_index,status FROM draw_response_parts ORDER BY part_index'), [{ part_index: 0, status: 'sent' }, { part_index: 1, status: 'sent' }]);
});

test('fallback recovery queues an unprepared expired draw and Bot retry completes without an interaction token', async t => {
  const { store, env, transport } = await setup(t);
  await reserve(store, false);
  const recovery = new Store(store.db, 32);
  const discord = transport.client();
  await recoverDrawResponses(recovery, discord, NOW + 3 * 60_000);
  assert.equal(discord.requestsUsed, 0);
  await run(store, env, transport, NOW + 3 * 60_000);
  assert.equal(transport.posts, 1);
  assert.deepEqual(await store.one('SELECT post_id,status FROM draw_responses'), { post_id: 'discord:100', status: 'sent' });
  assert.doesNotMatch(JSON.stringify(await store.all('SELECT payload FROM outbox')), /token|hm=|"data"/);
});

test('a crash after manifest registration preserves the retry plan so the next invocation still sends the same quote', async t => {
  const { store, env, transport } = await setup(t);
  await reserve(store);
  store.db.sqlite.exec(`CREATE TRIGGER interrupt_draw_send BEFORE UPDATE OF status ON outbox
    WHEN NEW.id='draw-retry:200' AND NEW.status='sending' BEGIN SELECT RAISE(ABORT,'simulated process interruption'); END;`);
  await run(store, env, transport);
  assert.equal(transport.posts, 0);
  assert.deepEqual(await store.one('SELECT expected_ready,status FROM draw_responses'), { expected_ready: 1, status: 'pending' });
  const saved = await store.one<{ payload: string }>("SELECT payload FROM outbox WHERE id='draw-retry:200'");
  assert.ok(JSON.parse(saved!.payload).quotePart, 'the source descriptor must commit before expected_ready');
  store.db.sqlite.exec('DROP TRIGGER interrupt_draw_send');
  await run(store, env, transport, NOW + 120_000);
  assert.equal(transport.posts, 1);
  assert.deepEqual(await store.one('SELECT post_id,status FROM draw_responses'), { post_id: 'discord:100', status: 'sent' });
});

test('an unclear Bot POST recovers its uploaded attachment from history and never sends the first part twice', async t => {
  const { store, env, transport } = await setup(t);
  await reserve(store);
  transport.failAfterSend = true;
  await run(store, env, transport);
  assert.deepEqual(await store.one("SELECT status FROM outbox WHERE id='draw-retry:200'"), { status: 'uncertain' });
  assert.deepEqual(await store.one('SELECT status,expected_ready FROM draw_responses'), { status: 'pending', expected_ready: 1 });
  await run(store, env, transport, NOW + 120_000);
  assert.equal(transport.posts, 1);
  assert.equal(transport.messages.length, 1);
  assert.deepEqual(await store.one('SELECT message_id,status FROM draw_responses'), { message_id: '900', status: 'sent' });
  assert.deepEqual(await store.one("SELECT message_id,post_id FROM post_messages WHERE kind='draw'"), { message_id: '900', post_id: 'discord:100' });
});

test('a durable Bot retry outlives the interaction token and delays weekly closing until its real copy is recovered', async t => {
  const { store, env, transport } = await setup(t);
  await reserve(store);
  transport.failAfterSend = true;
  await run(store, env, transport);
  const recoveryClient = transport.client();
  await recoverDrawResponses(new Store(store.db, 32), recoveryClient, NOW + 20 * 60_000);
  assert.equal(recoveryClient.requestsUsed, 0, 'active Bot retries own history recovery without an interaction-metadata scan');
  assert.deepEqual(await store.one('SELECT expected_ready,status FROM draw_responses'), { expected_ready: 1, status: 'pending' });
  const closeAt = NOW + 7 * 86_400_000;
  await createVoteRuns(store, closeAt);
  const votes = transport.client();
  for (let index = 0; index < 3; index++) { await scanVotes(store, votes, closeAt + index); await finishVoteRun(store, closeAt + index); }
  assert.equal(await store.one('SELECT * FROM weekly_results'), null, 'an unresolved first copy must hold settlement');
  await run(store, env, transport, closeAt + 10);
  assert.equal(transport.posts, 1);
  assert.deepEqual(await store.one('SELECT status,message_id FROM draw_responses'), { status: 'sent', message_id: '900' });
  await createVoteRuns(store, closeAt + 20);
  for (let index = 0; index < 4; index++) { await scanVotes(store, votes, closeAt + 20 + index); await finishVoteRun(store, closeAt + 20 + index); }
  assert.deepEqual(await store.one('SELECT week FROM weekly_results'), { week: weekKey(NOW) });
  assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='900'"), { post_id: 'discord:100', kind: 'draw' });
});

test('permanently unavailable unprepared images release the reservation without consuming a draw round', async t => {
  const { store, env, transport } = await setup(t);
  await reserve(store);
  transport.sourceMissing = true;
  await run(store, env, transport);
  assert.equal(transport.posts, 0);
  assert.equal(await store.one('SELECT * FROM draw_responses'), null);
  assert.equal(await store.one('SELECT * FROM draw_history'), null);
  assert.deepEqual(await store.one("SELECT status FROM outbox WHERE id='draw-retry:200'"), { status: 'cancelled' });
  assert.deepEqual(await store.one('SELECT media_missing FROM quote_sources'), { media_missing: 1 });
});

test('a complete empty history check allows a never-sent retry with lost images to release its prepared receipt safely', async t => {
  const { store, env, transport } = await setup(t);
  await reserve(store);
  transport.failBeforeSend = true;
  await run(store, env, transport);
  assert.equal(transport.messages.length, 0);
  assert.deepEqual(await store.one('SELECT expected_ready,status FROM draw_responses'), { expected_ready: 1, status: 'pending' });
  transport.sourceMissing = true;
  await run(store, env, transport, NOW + 120_000);
  assert.equal(transport.posts, 1);
  assert.equal(await store.one('SELECT * FROM draw_responses'), null);
  assert.equal(await store.one('SELECT * FROM draw_history'), null);
  assert.deepEqual(await store.one("SELECT status FROM outbox WHERE id='draw-retry:200'"), { status: 'cancelled' });
});

test('a prepared intent whose absence has not been proven becomes unresolved rather than blocking weekly settlement forever', async t => {
  const { store, env, transport } = await setup(t);
  const intent = await reserve(store, false);
  const post = (await store.post('discord:100'))!;
  const plans = await planQuoteMessages(store, transport.client(), post);
  await registerDrawParts(store, intent, { quoteParts: plans, files: [{ filename: 'image-0.png', data: BYTES, contentType: 'image/png' }] });
  await store.enqueue('draw-retry:200', 'draw_retry', '50', { postId: post.id, parentInteractionId: intent.interaction_id, quotePart: plans[0] }, NOW);
  transport.sourceMissing = true;
  await run(store, env, transport);
  assert.equal(transport.posts, 0);
  assert.deepEqual(await store.one('SELECT status FROM draw_responses'), { status: 'unresolved' });
  assert.deepEqual(await store.one("SELECT status FROM outbox WHERE id='draw-retry:200'"), { status: 'cancelled' });
  assert.deepEqual(await store.one('SELECT cycle,receipt_id FROM draw_history'), { cycle: 1, receipt_id: '200' });
});

test('withdrawal cancels a pending durable retry and its parts before any public message is sent', async t => {
  const { store, env, transport } = await setup(t);
  await reserve(store);
  const withdraw: SigmaInteraction = { ...request('201'), member: { user: { id: '30' }, permissions: '32' }, data: { name: 'sig', options: [{ name: '撤選', options: [{ name: '貼文', value: 'https://discord.com/channels/20/50/100' }] }] } };
  const response = await handleInteraction(withdraw, env, new Store(store.db, 32), transport.client(), NOW + 1);
  assert.equal(response.content, '已撤選。');
  await run(store, env, transport);
  assert.equal(transport.posts, 0);
  assert.deepEqual(await store.one('SELECT status FROM draw_responses'), { status: 'cancelled' });
  assert.deepEqual(await store.one("SELECT status FROM outbox WHERE id='draw-retry:200'"), { status: 'cancelled' });
});
