import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createTestStore } from './helpers/d1.ts';
import { deliverDrawResponse, recordDrawPart, recoverDrawResponses, registerDrawParts, releaseDrawReservation, type DrawResponse } from '../src/draw-responses.ts';
import { attachmentManifest, type QuotePartDescriptor } from '../src/discord/media.ts';
import type { DiscordClient, DiscordMessage, MessagePayload } from '../src/discord/client.ts';
import { weekKey } from '../src/domain/time.ts';
import { Store } from '../src/store.ts';

const NOW = Date.parse('2026-10-19T01:00:00Z');
const ORIGINAL = NOW - 30 * 86_400_000;
const IMAGE = new Uint8Array([1, 3, 5, 7]);
type TestStore = ReturnType<typeof createTestStore>;
async function setup(t: TestContext) {
  const store = createTestStore(); t.after(() => store.db.close());
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,delivered_at,week)
    VALUES ('discord:100','author','','https://discord.com/channels/guild/channel/100','quote',?,'posted',?,?)`, [NOW, NOW, weekKey(NOW)]);
  await store.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES ('discord:100','guild','channel','100','author','作者',?,?,1,1)`, [ORIGINAL, NOW]);
  await store.run(`INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES ('100','discord:100','channel','source',?)`, [ORIGINAL]);
  await store.run(`INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at) VALUES ('interaction','discord:100','channel',?)`, [NOW]);
  const intent = (await store.one<DrawResponse>("SELECT * FROM draw_responses WHERE interaction_id='interaction'"))!;
  return { store, intent };
}
function descriptor(content: string | undefined, source = 'attachment-1'): QuotePartDescriptor {
  return { version: 1, postId: 'discord:100', ...(content === undefined ? {} : { content }), sourceAttachmentIds: [source],
    attachments: [{ attachmentId: source, filename: `${source}.png`, contentType: 'image/png', size: IMAGE.length }] };
}
function payload(parts = [descriptor(undefined)]): MessagePayload {
  return { postId: 'discord:100', sourceAttachmentIds: ['attachment-1'], quoteParts: parts,
    files: [{ filename: 'attachment-1.png', contentType: 'image/png', data: IMAGE }] };
}
function message(id = 'draw-first', url = 'https://cdn.discordapp.com/attachments/1/2/right.png'): DiscordMessage {
  return { id, channel_id: 'channel', author: { id: 'bot', bot: true }, content: '', timestamp: new Date(NOW + 100).toISOString(),
    edited_timestamp: null, interaction_metadata: { id: 'interaction', type: 2 },
    attachments: [{ id: 'uploaded', filename: 'attachment-1.png', size: IMAGE.length, url }] };
}
function client(methods: Partial<DiscordClient>) { return methods as DiscordClient; }

test('pure image draws persist hashes before sending and successful PATCH does not redownload its own images', async t => {
  const { store, intent } = await setup(t);
  let edits = 0;
  const discord = client({
    async editOriginalInteraction() {
      edits++;
      const saved = await store.one<{ expected_ready: number; expected_attachments: string }>('SELECT expected_ready,expected_attachments FROM draw_responses');
      assert.equal(saved!.expected_ready, 1);
      assert.deepEqual(JSON.parse(saved!.expected_attachments), await attachmentManifest(payload()));
      return message();
    },
    async downloadAttachment() { assert.fail('a successful PATCH must not download the uploaded image again'); },
  });
  await deliverDrawResponse(store, discord, 'application', 'temporary-secret', intent, payload());
  await deliverDrawResponse(store, discord, 'application', 'temporary-secret', intent, payload());
  assert.equal(edits, 1);
  assert.deepEqual(await store.one('SELECT message_id,status FROM draw_responses'), { message_id: 'draw-first', status: 'sent' });
  assert.deepEqual(await store.one('SELECT message_id,status FROM draw_response_parts'), { message_id: 'draw-first', status: 'sent' });
  assert.doesNotMatch(JSON.stringify(await store.all('SELECT * FROM draw_response_parts')), /temporary-secret|https:|"data"/);
});

test('uncertain pure image sends recover only the correct attachment bytes, never another empty message', async t => {
  const { store, intent } = await setup(t);
  let edits = 0;
  const discord = client({
    async editOriginalInteraction() { edits++; throw new Error('transport failed after send'); },
    async getOriginalInteraction() { throw new Error('temporary GET failure'); },
    async getMe() { return { id: 'bot', bot: true }; },
    async getMessages() { return [message('wrong', 'https://cdn.discordapp.com/attachments/1/2/wrong.png'), message('right')]; },
    async downloadAttachment(url) { return { data: url.includes('wrong') ? new Uint8Array([9, 9, 9, 9]) : IMAGE, contentType: 'image/png' }; },
  });
  await deliverDrawResponse(store, discord, 'application', 'never-persist-this', intent, payload());
  assert.deepEqual(await store.one('SELECT status FROM draw_responses'), { status: 'pending' });
  await recoverDrawResponses(new Store(store.db), discord, NOW + 1000);
  assert.equal(edits, 1);
  assert.deepEqual(await store.one('SELECT message_id,status FROM draw_responses'), { message_id: 'right', status: 'sent' });
  assert.equal(await store.one("SELECT message_id FROM post_messages WHERE message_id='wrong'"), null);
  assert.deepEqual(await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='right'"), { post_id: 'discord:100', kind: 'draw' });
});

test('quote recovery without a committed manifest does not infer a pure image match from empty text', async t => {
  const { store } = await setup(t);
  const discord = client({ async getMe() { assert.fail('unprepared quotes must not read message history'); } });
  await recoverDrawResponses(store, discord, NOW + 1000);
  assert.deepEqual(await store.one('SELECT message_id,status FROM draw_responses'), { message_id: null, status: 'pending' });
  assert.equal((await store.all('SELECT * FROM post_messages')).length, 1);
});

test('an expired unprepared draw queues one durable Bot retry without reading history or retaining tokens', async t => {
  const { store } = await setup(t);
  const discord = client({ async getMe() { assert.fail('unprepared quotes must not read history'); } });
  await recoverDrawResponses(store, discord, NOW + 3 * 60_000);
  await recoverDrawResponses(store, discord, NOW + 9 * 60_000);
  const jobs = await store.all<{ id: string; kind: string; channel_id: string; payload: string }>('SELECT id,kind,channel_id,payload FROM outbox');
  assert.equal(jobs.length, 1);
  assert.deepEqual({ ...jobs[0], payload: JSON.parse(jobs[0]!.payload) }, {
    id: 'draw-retry:interaction', kind: 'draw_retry', channel_id: 'channel', payload: { postId: 'discord:100', parentInteractionId: 'interaction' },
  });
  assert.deepEqual(await store.one('SELECT status,expected_ready,retry_at FROM draw_responses'), { status: 'pending', expected_ready: 0, retry_at: NOW + 14 * 60_000 });
  assert.deepEqual(await store.one('SELECT cycle,receipt_id FROM draw_history'), { cycle: 1, receipt_id: 'interaction' });
});

test('withdrawal during preparation prevents committing or sending a prepared draw', async t => {
  const { store, intent } = await setup(t);
  await store.run("UPDATE posts SET status='excluded'");
  await assert.rejects(registerDrawParts(store, intent, payload()), /saved send intent/);
  assert.deepEqual(await store.one('SELECT expected_ready FROM draw_responses'), { expected_ready: 0 });
  assert.equal(await store.one('SELECT * FROM draw_response_parts'), null);
  assert.equal(await store.one('SELECT * FROM outbox'), null);
});

test('multipart draw intents enqueue stable descriptors and map every sent part to the same quote', async t => {
  const { store, intent } = await setup(t);
  const parts = [descriptor(undefined), descriptor('剩下這句', 'attachment-2')];
  const first = payload(parts);
  await registerDrawParts(store, intent, first);
  const before = await store.all('SELECT * FROM draw_response_parts ORDER BY part_index');
  assert.equal(before.length, 2);
  const job = await store.one<{ id: string; kind: string; payload: string }>("SELECT id,kind,payload FROM outbox WHERE kind='quote_part'");
  assert.equal(job!.id, 'draw-part:interaction:1');
  assert.deepEqual(JSON.parse(job!.payload), { postId: 'discord:100', quotePart: parts[1], parentInteractionId: 'interaction', partIndex: 1 });
  const second = { ...message('draw-second'), content: '剩下這句' };
  await recordDrawPart(store, intent, second, 1);
  assert.equal(await store.one("SELECT message_id FROM post_messages WHERE message_id='draw-second'"), null, 'extra parts stay gated until the original draw is confirmed');
  const discord = client({ async editOriginalInteraction() { return message(); } });
  await deliverDrawResponse(store, discord, 'application', 'secret', intent, first);
  await recordDrawPart(store, intent, second, 1); await recordDrawPart(store, intent, second, 1);
  assert.deepEqual(await store.all("SELECT message_id,post_id FROM post_messages WHERE kind='draw' ORDER BY message_id"), [
    { message_id: 'draw-first', post_id: 'discord:100' }, { message_id: 'draw-second', post_id: 'discord:100' },
  ]);
  assert.deepEqual(await store.all('SELECT part_index,status FROM draw_response_parts ORDER BY part_index'), [{ part_index: 0, status: 'sent' }, { part_index: 1, status: 'sent' }]);
  assert.equal((await store.all("SELECT id FROM outbox WHERE kind='quote_part'")).length, 1);
  assert.deepEqual(await store.one('SELECT week,delivered_at FROM posts'), { week: weekKey(NOW), delivered_at: NOW });
});

test('planning many parts uses constant D1 statements instead of spending a query per attachment batch', async t => {
  const { store, intent } = await setup(t);
  const plans = Array.from({ length: 12 }, (_, index) => descriptor(`第${index}段`, `attachment-${index + 1}`));
  const bounded = new Store(store.db, 8);
  await registerDrawParts(bounded, intent, { ...payload(plans), content: '第0段' });
  assert.equal(bounded.queries, 4);
  assert.equal((await store.all('SELECT * FROM draw_response_parts')).length, 12);
  assert.equal((await store.all("SELECT * FROM outbox WHERE kind='quote_part'")).length, 11);
});

async function reserveAgain(store: TestStore, id: string, cycle = 2, now = NOW + 100) {
  await store.run(`INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at,cycle) VALUES (?,'discord:100','channel',?,?)`, [id, now, cycle]);
}

test('missing images release an unsent first draw without consuming a cycle or retaining a last result', async t => {
  const { store } = await setup(t);
  assert.equal(await releaseDrawReservation(store, 'interaction', 'discord:100', NOW), true);
  assert.equal(await store.one('SELECT * FROM draw_history'), null);
  assert.equal(await store.one('SELECT * FROM draw_responses'), null);
  assert.equal(await store.one("SELECT * FROM settings WHERE key='draw_last_post_id'"), null);
  assert.deepEqual(await store.one('SELECT media_missing,media_retry_at FROM quote_sources'), { media_missing: 1, media_retry_at: NOW + 3_600_000 });
  assert.equal(await releaseDrawReservation(store, 'interaction', 'discord:100', NOW + 1), false);
});

test('a failed next cycle restores the previous completed receipt and draw time', async t => {
  const { store } = await setup(t);
  await store.run("UPDATE draw_responses SET status='sent',expected_ready=1 WHERE interaction_id='interaction'");
  await reserveAgain(store, 'next-cycle');
  assert.deepEqual(await store.one("SELECT previous_cycle,previous_drawn_at,previous_receipt_id FROM draw_responses WHERE interaction_id='next-cycle'"),
    { previous_cycle: 1, previous_drawn_at: NOW, previous_receipt_id: 'interaction' });
  assert.equal(await releaseDrawReservation(store, 'next-cycle', 'discord:100', NOW + 200), true);
  assert.deepEqual(await store.one('SELECT cycle,drawn_at,receipt_id FROM draw_history'), { cycle: 1, drawn_at: NOW, receipt_id: 'interaction' });
  assert.deepEqual(await store.one('SELECT interaction_id,status FROM draw_responses'), { interaction_id: 'interaction', status: 'sent' });
});

test('releasing an older parallel draw preserves the newer receipt and skips the removed predecessor on a later rollback', async t => {
  const { store } = await setup(t);
  await reserveAgain(store, 'newer');
  assert.equal(await releaseDrawReservation(store, 'interaction', 'discord:100', NOW + 200), true);
  assert.deepEqual(await store.one('SELECT cycle,drawn_at,receipt_id FROM draw_history'), { cycle: 2, drawn_at: NOW + 100, receipt_id: 'newer' });
  assert.deepEqual(await store.one("SELECT previous_cycle,previous_drawn_at,previous_receipt_id FROM draw_responses WHERE interaction_id='newer'"),
    { previous_cycle: null, previous_drawn_at: null, previous_receipt_id: null });
  assert.equal(await releaseDrawReservation(store, 'newer', 'discord:100', NOW + 300), true);
  assert.equal(await store.one('SELECT * FROM draw_history'), null, 'a released older reservation must not reappear');
});

test('rollback restores an earlier legacy receipt with a null owner and never erases a newer direct draw', async t => {
  const { store } = await setup(t);
  await releaseDrawReservation(store, 'interaction', 'discord:100', NOW);
  await store.run(`INSERT INTO draw_history(post_id,cycle,drawn_at,receipt_id) VALUES ('discord:100',3,?,NULL)`, [NOW - 100]);
  await reserveAgain(store, 'next', 4);
  await releaseDrawReservation(store, 'next', 'discord:100', NOW + 200);
  assert.deepEqual(await store.one('SELECT cycle,drawn_at,receipt_id FROM draw_history'), { cycle: 3, drawn_at: NOW - 100, receipt_id: null });
  await reserveAgain(store, 'pending', 4);
  await store.run('UPDATE draw_history SET cycle=5,drawn_at=?,receipt_id=NULL', [NOW + 300]);
  await releaseDrawReservation(store, 'pending', 'discord:100', NOW + 400);
  assert.deepEqual(await store.one('SELECT cycle,drawn_at,receipt_id FROM draw_history'), { cycle: 5, drawn_at: NOW + 300, receipt_id: null });
});

test('a committed send intent can never be released after its first response may have been sent', async t => {
  const { store, intent } = await setup(t);
  await registerDrawParts(store, intent, payload());
  assert.equal(await releaseDrawReservation(store, 'interaction', 'discord:100', NOW + 100), false);
  assert.deepEqual(await store.one('SELECT expected_ready,status FROM draw_responses'), { expected_ready: 1, status: 'pending' });
  assert.deepEqual(await store.one('SELECT cycle,receipt_id FROM draw_history'), { cycle: 1, receipt_id: 'interaction' });
  assert.deepEqual(await store.one('SELECT media_missing FROM quote_sources'), { media_missing: 0 });
});
