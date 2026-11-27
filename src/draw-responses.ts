import { DiscordClient, DiscordError, type DiscordMessage, type MessagePayload } from './discord/client.ts';
import { renderPost } from './discord/render.ts';
import { attachmentManifest, matchesAttachmentManifest, type AttachmentManifest, type QuotePartDescriptor } from './discord/media.ts';
import { weekKey } from './domain/time.ts';
import { Store, safeError } from './store.ts';

export interface DrawResponse {
  interaction_id: string;
  post_id: string;
  channel_id: string;
  requested_at: number;
  message_id: string | null;
  status: string;
  scan_before: string | null;
  expected_content?: string | null;
  expected_attachments?: string | null;
  expected_ready?: number;
  active_retry?: number;
}

interface ExpectedResponse { content: string; attachments: AttachmentManifest; status?: string }

function firstDrawPayload(intent: DrawResponse, input: MessagePayload | MessagePayload[]): MessagePayload {
  if (!Array.isArray(input)) return input;
  const first = input[0];
  if (!first) throw new Error('Draw response has no parts');
  if (first.quoteParts) return first;
  const quoteParts: QuotePartDescriptor[] = input.map(part => {
    const files = part.files ?? [];
    const ids = part.sourceAttachmentIds ?? [];
    if (files.length !== ids.length) throw new Error('Draw image parts require their source attachment identities');
    return {
      version: 1, postId: intent.post_id, ...(part.content === undefined ? {} : { content: part.content }),
      sourceAttachmentIds: ids,
      attachments: files.map((file, index) => ({ attachmentId: ids[index]!, filename: file.filename, contentType: file.contentType, size: file.data.byteLength })),
      ...(part.message_reference ? { replyTo: part.message_reference.message_id } : {}),
      ...(!intent.post_id.startsWith('discord:') ? { legacy: true as const } : {}),
    };
  });
  return { ...first, quoteParts };
}

export function responseInteractionId(message: DiscordMessage): string | undefined {
  return message.interaction_metadata?.id ?? message.interaction?.id;
}

async function matchesResponse(discord: DiscordClient, message: DiscordMessage, intent: DrawResponse, expected: ExpectedResponse, requireMetadata = false, strictAttachments = true): Promise<boolean> {
  const interactionId = responseInteractionId(message);
  return !!message.id && message.channel_id === intent.channel_id
    && !(Number(message.flags ?? 0) & (64 | 128))
    && (requireMetadata ? interactionId === intent.interaction_id : !interactionId || interactionId === intent.interaction_id)
    && message.content === expected.content
    && Number.isFinite(Date.parse(message.timestamp))
    && (strictAttachments ? await matchesAttachmentManifest(discord, message, expected.attachments)
      : (message.attachments ?? []).length === expected.attachments.length
        && expected.attachments.every((attachment, index) => {
          const actual = message.attachments![index]!;
          return actual.filename === attachment.filename && (actual.size === undefined || actual.size === attachment.size);
        }));
}

function savedExpectation(intent: DrawResponse): ExpectedResponse | undefined {
  if (!intent.expected_ready) return undefined;
  const attachments: unknown = JSON.parse(intent.expected_attachments ?? 'null');
  if (!Array.isArray(attachments) || !attachments.every(item => item && typeof item === 'object'
    && typeof item.filename === 'string' && Number.isSafeInteger(item.size) && item.size > 0
    && typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(item.sha256))) {
    throw new Error('Invalid saved draw attachment manifest');
  }
  return { content: intent.expected_content ?? '', attachments: attachments as AttachmentManifest, status: intent.status };
}

/** Commit the exact first response and every remaining part before sending anything.
 * Extra parts use durable Bot-authorized jobs; interaction tokens never enter D1.
 */
export async function registerDrawParts(store: Store, intent: DrawResponse, payload: MessagePayload): Promise<ExpectedResponse> {
  const manifest = await attachmentManifest(payload);
  const content = payload.content ?? '';
  const serialized = JSON.stringify(manifest);
  const parts = JSON.stringify(payload.quoteParts ?? []);
  const statements: [string, import('./store.ts').Bind[]][] = [
    [`UPDATE draw_responses SET expected_content=?,expected_attachments=?,expected_ready=1
      WHERE interaction_id=? AND post_id=? AND expected_ready=0 AND status='pending'
        AND EXISTS(SELECT 1 FROM posts WHERE id=draw_responses.post_id AND status<>'excluded')`,
    [content, serialized, intent.interaction_id, intent.post_id]],
    [`INSERT OR IGNORE INTO draw_response_parts(interaction_id,part_index,descriptor,content,manifest)
        SELECT ?,CAST(j.key AS INTEGER),j.value,COALESCE(json_extract(j.value,'$.content'),''),CASE WHEN CAST(j.key AS INTEGER)=0 THEN ? ELSE NULL END
        FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM draw_responses
          WHERE interaction_id=? AND post_id=? AND expected_ready=1 AND expected_content=? AND expected_attachments=?)`,
      [intent.interaction_id, serialized, parts, intent.interaction_id, intent.post_id, content, serialized]],
    [`INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
        SELECT 'draw-part:'||?||':'||CAST(j.key AS TEXT),'quote_part',?,
          json_object('postId',?,'quotePart',json(j.value),'parentInteractionId',?,'partIndex',CAST(j.key AS INTEGER)),?,?
        FROM json_each(?) j WHERE CAST(j.key AS INTEGER)>0 AND EXISTS(SELECT 1 FROM draw_responses
          WHERE interaction_id=? AND post_id=? AND expected_ready=1 AND expected_content=? AND expected_attachments=?)`,
      [intent.interaction_id, intent.channel_id, intent.post_id, intent.interaction_id, intent.requested_at, intent.requested_at,
        parts, intent.interaction_id, intent.post_id, content, serialized]],
  ];
  await store.batch(statements);
  const row = await store.one<DrawResponse>('SELECT * FROM draw_responses WHERE interaction_id=? AND post_id=?', [intent.interaction_id, intent.post_id]);
  const expected = row && savedExpectation(row);
  if (!expected || expected.content !== content || JSON.stringify(expected.attachments) !== serialized) {
    throw new Error('Draw response differs from its saved send intent');
  }
  return expected;
}

/** Save public Discord identity and its source together, never interaction tokens. */
export async function recordDrawResponse(store: Store, intent: DrawResponse, message: DiscordMessage): Promise<void> {
  const sentAt = Date.parse(message.timestamp);
  if (!message.id || message.channel_id !== intent.channel_id || !Number.isFinite(sentAt)) throw new Error('Invalid draw response identity');
  await store.batch([
    [`INSERT OR IGNORE INTO post_messages(message_id,post_id,channel_id,kind,sent_at)
      VALUES (?,?,?,'draw',?)`, [message.id, intent.post_id, message.channel_id, sentAt]],
    [`UPDATE draw_responses SET message_id=?,status='sent',scan_before=NULL WHERE interaction_id=? AND post_id=?`,
      [message.id, intent.interaction_id, intent.post_id]],
    [`UPDATE draw_response_parts SET message_id=?,status='sent' WHERE interaction_id=? AND part_index=0`,
      [message.id, intent.interaction_id]],
    [`UPDATE posts SET week=COALESCE(week,?),delivered_at=COALESCE(delivered_at,?) WHERE id=? AND status<>'excluded'`,
      [weekKey(sentAt), sentAt, intent.post_id]],
  ]);
}

/** Extra public parts remain independent vote-countable appearances of one quote. */
export async function recordDrawPart(
  store: Store, intent: Pick<DrawResponse, 'interaction_id' | 'post_id' | 'channel_id'>,
  message: DiscordMessage, partIndex: number,
): Promise<void> {
  const sentAt = Date.parse(message.timestamp);
  if (!Number.isInteger(partIndex) || partIndex < 1 || !message.id || message.channel_id !== intent.channel_id || !Number.isFinite(sentAt)) {
    throw new Error('Invalid draw part identity');
  }
  await store.batch([
    [`INSERT OR IGNORE INTO post_messages(message_id,post_id,channel_id,kind,sent_at)
      SELECT ?,?,?,'draw',? WHERE EXISTS(SELECT 1 FROM draw_response_parts part JOIN draw_responses parent ON parent.interaction_id=part.interaction_id
        WHERE part.interaction_id=? AND part.part_index=? AND parent.post_id=? AND parent.channel_id=? AND parent.status='sent')`,
      [message.id, intent.post_id, message.channel_id, sentAt, intent.interaction_id, partIndex, intent.post_id, intent.channel_id]],
    [`UPDATE draw_response_parts SET message_id=?,status='sent' WHERE interaction_id=? AND part_index=?
      AND EXISTS(SELECT 1 FROM post_messages WHERE message_id=? AND post_id=? AND channel_id=?)`,
      [message.id, intent.interaction_id, partIndex, message.id, intent.post_id, intent.channel_id]],
  ]);
}

/** Release only an unsent reservation owned by this interaction. A later draw
 * may already own the same post's cycle, so neither its receipt nor history may
 * be removed. Successor snapshots skip this released intent during rollbacks.
 */
export async function releaseDrawReservation(store: Store, interactionId: string, postId: string, now: number): Promise<boolean> {
  const results = await store.batch([
    [`UPDATE draw_responses SET
        previous_cycle=(SELECT previous_cycle FROM draw_responses old WHERE old.interaction_id=?),
        previous_drawn_at=(SELECT previous_drawn_at FROM draw_responses old WHERE old.interaction_id=?),
        previous_receipt_id=(SELECT previous_receipt_id FROM draw_responses old WHERE old.interaction_id=?)
      WHERE post_id=? AND previous_receipt_id=? AND EXISTS(SELECT 1 FROM draw_responses old
        WHERE old.interaction_id=? AND old.post_id=? AND old.status='pending' AND old.expected_ready=0)`,
      [interactionId, interactionId, interactionId, postId, interactionId, interactionId, postId]],
    [`UPDATE quote_sources SET media_missing=1,media_retry_at=? WHERE post_id=? AND EXISTS(SELECT 1 FROM draw_responses
        WHERE interaction_id=? AND post_id=? AND status='pending' AND expected_ready=0)`,
      [now + 3_600_000, postId, interactionId, postId]],
    [`UPDATE draw_history SET
        cycle=(SELECT previous_cycle FROM draw_responses WHERE interaction_id=?),
        drawn_at=(SELECT previous_drawn_at FROM draw_responses WHERE interaction_id=?),
        receipt_id=(SELECT previous_receipt_id FROM draw_responses WHERE interaction_id=?)
      WHERE post_id=? AND receipt_id=? AND EXISTS(SELECT 1 FROM draw_responses
        WHERE interaction_id=? AND post_id=? AND status='pending' AND expected_ready=0 AND previous_cycle IS NOT NULL)`,
      [interactionId, interactionId, interactionId, postId, interactionId, interactionId, postId]],
    [`DELETE FROM draw_history WHERE post_id=? AND receipt_id=? AND EXISTS(SELECT 1 FROM draw_responses
        WHERE interaction_id=? AND post_id=? AND status='pending' AND expected_ready=0 AND previous_cycle IS NULL)`,
      [postId, interactionId, interactionId, postId]],
    [`DELETE FROM draw_responses WHERE interaction_id=? AND post_id=? AND status='pending' AND expected_ready=0`, [interactionId, postId]],
    [`INSERT OR REPLACE INTO settings(key,value) SELECT 'draw_last_post_id',post_id FROM draw_history ORDER BY drawn_at DESC,post_id DESC LIMIT 1`, []],
    [`DELETE FROM settings WHERE key='draw_last_post_id' AND NOT EXISTS(SELECT 1 FROM draw_history)`, []],
  ]);
  return !!results[4]!.meta.changes;
}

/** PATCH is idempotent, and any unclear outcome is checked before being abandoned.
 * A failed mapping must never replace a successfully posted draw with error text.
 */
export async function deliverDrawResponse(
  store: Store, discord: DiscordClient, applicationId: string, token: string,
  intent: DrawResponse, input: MessagePayload | MessagePayload[],
): Promise<void> {
  let expected: ExpectedResponse;
  let payload: MessagePayload;
  try {
    payload = firstDrawPayload(intent, input);
    expected = await registerDrawParts(store, intent, payload);
    if (expected.status === 'sent' || expected.status === 'cancelled') return;
  } catch (error) {
    console.warn('draw_response_preparation_pending', safeError(error));
    return;
  }
  try {
    const sent = await discord.editOriginalInteraction(applicationId, token, payload);
    // A successful authenticated PATCH gives us the sent response directly. Its
    // metadata suffices here; hashes are reserved for uncertain/history recovery.
    if (!await matchesResponse(discord, sent, intent, expected, false, false)) throw new Error('Discord draw response did not match its intent');
    await recordDrawResponse(store, intent, sent);
    return;
  } catch (error) {
    console.warn('draw_response_pending', safeError(error));
  }
  try {
    const existing = await discord.getOriginalInteraction(applicationId, token);
    if (await matchesResponse(discord, existing, intent, expected)) await recordDrawResponse(store, intent, existing);
  } catch (error) {
    // The durable intent lets a later scheduled read repair the mapping with Bot
    // authorization. Tokens expire and intentionally never enter D1 or job data.
    console.warn('draw_response_recovery_pending', safeError(error));
  }
}

/** Recover one pending draw with one bounded page; cursors survive Worker restarts. */
export async function recoverDrawResponses(store: Store, discord: DiscordClient, now: number): Promise<void> {
  if (store.queries + 8 > store.maxQueries) return;
  const intent = await store.one<DrawResponse>(`SELECT r.*,EXISTS(SELECT 1 FROM outbox o
      WHERE o.kind='draw_retry' AND o.status IN ('pending','sending','uncertain')
        AND json_extract(o.payload,'$.parentInteractionId')=r.interaction_id) AS active_retry
    FROM draw_responses r WHERE r.status='pending' AND r.retry_at<=?
    ORDER BY r.requested_at,r.interaction_id LIMIT 1`, [now]);
  if (!intent) return;
  const post = await store.post(intent.post_id);
  if (!post || post.status === 'excluded') {
    await store.run("UPDATE draw_responses SET status='cancelled',scan_before=NULL WHERE interaction_id=? AND status='pending'", [intent.interaction_id]);
    return;
  }
  if (intent.active_retry) {
    // A Bot-authorized retry has its own nonce and durable history pagination.
    // Its messages have no interaction metadata and must not expire with the
    // original interaction token while the outbox is still reconciling them.
    await store.run("UPDATE draw_responses SET retry_at=? WHERE interaction_id=? AND status='pending'", [now + 300000, intent.interaction_id]);
    return;
  }
  let expected = savedExpectation(intent);
  if (!expected && intent.post_id.startsWith('discord:')) {
    // A CDN/Discord failure can happen before the first response is prepared.
    // The public Bot-authorized retry owns its nonce and survives token expiry.
    const statements: [string, import('./store.ts').Bind[]][] = [];
    if (now - intent.requested_at >= 3 * 60_000) statements.push([
      `INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
        SELECT 'draw-retry:'||interaction_id,'draw_retry',channel_id,
          json_object('postId',post_id,'parentInteractionId',interaction_id),?,?
        FROM draw_responses WHERE interaction_id=? AND post_id=? AND status='pending' AND expected_ready=0`,
      [now, now, intent.interaction_id, intent.post_id],
    ]);
    statements.push(["UPDATE draw_responses SET retry_at=? WHERE interaction_id=? AND status='pending'", [now + 300000, intent.interaction_id]]);
    await store.batch(statements);
    return;
  }
  if (!expected) {
    // Only pre-migration, text-only responses may be reconstructed. A quote with
    // no committed manifest must never be matched merely because its text is empty.
    const legacy = renderPost({ id: post.id, author: post.author, text: post.text, url: post.url, imageUrl: post.image_url });
    expected = { content: legacy.content ?? '', attachments: [] };
  }
  let messages: DiscordMessage[];
  let found: DiscordMessage | undefined;
  try {
    const bot = await discord.getMe();
    messages = await discord.getMessages(intent.channel_id, { limit: 100, ...(intent.scan_before ? { before: intent.scan_before } : {}) });
    for (const message of messages) {
      if (message.author.id === bot.id && await matchesResponse(discord, message, intent, expected, true)) {
        found = message;
        break;
      }
    }
  } catch (error) {
    const delay = Math.max(5 * 60_000, error instanceof DiscordError ? error.retryAfterMs : 0);
    await store.run(`UPDATE draw_responses SET retry_at=MAX(retry_at,?)
      WHERE interaction_id=? AND status='pending' AND scan_before IS ?`, [now + delay, intent.interaction_id, intent.scan_before]);
    throw error;
  }
  if (found) {
    await recordDrawResponse(store, intent, found);
    return;
  }
  const oldest = messages.at(-1);
  const oldestAt = oldest ? Date.parse(oldest.timestamp) : NaN;
  if (messages.length === 100 && oldest && Number.isFinite(oldestAt) && oldestAt >= intent.requested_at - 60_000) {
    if (oldest.id === intent.scan_before) throw new Error('Discord draw recovery pagination made no progress');
    await store.run("UPDATE draw_responses SET scan_before=? WHERE interaction_id=? AND status='pending'", [oldest.id, intent.interaction_id]);
  } else {
    // Recent deferred replies may still be completing while this page was read.
    // After token expiry and a complete scan, leave an explicit unresolved row
    // instead of blocking every later intent behind a message that never arrived.
    await store.run("UPDATE draw_responses SET scan_before=NULL,status=? WHERE interaction_id=? AND status='pending'",
      [now - intent.requested_at > 15 * 60_000 ? 'unresolved' : 'pending', intent.interaction_id]);
  }
}
