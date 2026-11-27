import type { Store } from '../store.ts';
import type { PostRow } from '../types.ts';
import {
  AttachmentUnavailableError, DiscordClient, DiscordError, MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENT_BYTES, MAX_MESSAGE_ATTACHMENTS, noMentions, safeAttachmentFilename,
  type DiscordMessage, type MessageFile, type MessagePayload,
} from './client.ts';
import { renderPost } from './render.ts';

export interface QuoteAttachmentManifest {
  filename: string;
  size: number;
  sha256: string;
}

export type AttachmentManifest = QuoteAttachmentManifest[];

/** A quote has no surviving text or images. The caller skips it without drawing it. */
export class MediaUnavailableError extends Error {
  constructor() { super('這則金句目前沒有可顯示的內容。'); this.name = 'MediaUnavailableError'; }
}

interface QuoteSource { guild_id: string; channel_id: string; message_id: string }
interface QuoteMedia { attachment_id: string; filename: string; content_type: string | null; size: number | null; position: number }

export interface QuotePartDescriptor {
  version: 1;
  postId: string;
  content?: string;
  sourceAttachmentIds: string[];
  attachments: Array<{ attachmentId: string; filename: string; contentType: string | null; size: number | null }>;
  replyTo?: string;
  legacy?: true;
}

/** Keep the original UTF-16 text exactly, including whitespace and Discord markdown. */
export function splitQuoteText(text: string, maximum = 2000): string[] {
  if (!Number.isSafeInteger(maximum) || maximum < 2) throw new RangeError('Quote text limit must be at least two');
  if (!text) return [];
  const parts: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + maximum);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    parts.push(text.slice(offset, end));
    offset = end;
  }
  return parts;
}

/** Plan without downloading images. Queue descriptors contain IDs and metadata, never bytes or signed URLs. */
export async function planQuoteMessages(store: Store, _discord: DiscordClient, post: PostRow, replyTo?: string): Promise<QuotePartDescriptor[]> {
  const source = await store.one<QuoteSource>('SELECT guild_id,channel_id,message_id FROM quote_sources WHERE post_id=?', [post.id]);
  if (!source) {
    const legacy = renderPost({ id: post.id, author: post.author, text: post.text, url: post.url }, { replyTo });
    return [{ version: 1, postId: post.id, content: legacy.content, sourceAttachmentIds: [], attachments: [], legacy: true, ...(replyTo ? { replyTo } : {}) }];
  }
  const media = await store.all<QuoteMedia>('SELECT attachment_id,filename,content_type,size,position FROM quote_media WHERE post_id=? ORDER BY position,attachment_id', [post.id]);
  const batches: QuotePartDescriptor['attachments'][] = [];
  let current: QuotePartDescriptor['attachments'] = [];
  let bytes = 0;
  const usedNames = new Set<string>();
  for (const saved of media) {
    if ((saved.content_type && !saved.content_type.toLowerCase().startsWith('image/')) ||
        (saved.size !== null && (!Number.isSafeInteger(saved.size) || saved.size <= 0 || saved.size > MAX_ATTACHMENT_BYTES))) continue;
    // Unknown sizes get the maximum allowance so preparation cannot accidentally exceed a message limit.
    const estimate = saved.size ?? MAX_ATTACHMENT_BYTES;
    if (current.length && (current.length === MAX_MESSAGE_ATTACHMENTS || bytes + estimate > MAX_MESSAGE_ATTACHMENT_BYTES)) {
      batches.push(current); current = []; bytes = 0;
    }
    let filename = safeAttachmentFilename(saved.filename, `image-${saved.position}`);
    if (usedNames.has(filename)) filename = safeAttachmentFilename(`${saved.position}-${filename}`);
    usedNames.add(filename);
    current.push({ attachmentId: saved.attachment_id, filename, contentType: saved.content_type, size: saved.size });
    bytes += estimate;
  }
  if (current.length) batches.push(current);
  const text = splitQuoteText(post.text);
  if (!text.length && !batches.length) throw new MediaUnavailableError();
  return Array.from({ length: Math.max(text.length, batches.length) }, (_, index) => ({
    version: 1, postId: post.id,
    ...(text[index] === undefined ? {} : { content: text[index] }),
    attachments: batches[index] ?? [], sourceAttachmentIds: (batches[index] ?? []).map(attachment => attachment.attachmentId),
    ...(index === 0 && replyTo ? { replyTo } : {}),
  }));
}

/** Refresh signed URLs just before downloading this one bounded part. This keeps memory below
 * the Worker limit even when a quote's total original attachments exceed 128 MiB.
 * https://docs.discord.com/developers/reference#signed-attachment-cdn-urls
 */
export async function prepareQuotePart(store: Store, discord: DiscordClient, post: PostRow, descriptor: QuotePartDescriptor): Promise<MessagePayload> {
  if (descriptor.version !== 1 || descriptor.postId !== post.id || descriptor.attachments.length > MAX_MESSAGE_ATTACHMENTS ||
      descriptor.attachments.length !== descriptor.sourceAttachmentIds.length ||
      descriptor.attachments.some((attachment, index) => attachment.attachmentId !== descriptor.sourceAttachmentIds[index]) ||
      (descriptor.content?.length ?? 0) > 2000) throw new MediaUnavailableError();
  if (descriptor.legacy) return noMentions({
    postId: post.id, content: descriptor.content,
    ...(descriptor.replyTo ? { message_reference: { message_id: descriptor.replyTo, fail_if_not_exists: false } } : {}),
  });
  const files: MessageFile[] = [];
  if (descriptor.attachments.length) {
    // One bounded join keeps even ten unavailable, separately queued image batches
    // within the same invocation's database allowance.
    const saved = await store.all<QuoteMedia & QuoteSource>(`SELECT q.guild_id,q.channel_id,q.message_id,m.attachment_id,m.filename,m.content_type,m.size,m.position
      FROM quote_sources q JOIN quote_media m ON m.post_id=q.post_id
      WHERE q.post_id=? AND m.attachment_id IN (${descriptor.sourceAttachmentIds.map(() => '?').join(',')})
      ORDER BY m.position,m.attachment_id`, [post.id, ...descriptor.sourceAttachmentIds]);
    const source = saved[0];
    let original: DiscordMessage | null = null;
    if (source) {
      try { original = await discord.getMessage(source.channel_id, source.message_id); }
      catch (error) {
        if (!(error instanceof DiscordError) || ![403, 404].includes(error.status)) throw error;
      }
    }
    let total = 0;
    const fingerprints: Array<{ attachmentId: string; sha256: string }> = [];
    for (const expected of descriptor.attachments) {
      const reference = saved.find(attachment => attachment.attachment_id === expected.attachmentId);
      if (!reference || (reference.content_type && !reference.content_type.toLowerCase().startsWith('image/'))) continue;
      const current = original?.attachments?.find(attachment => attachment.id === expected.attachmentId);
      if (!current?.url || (current.content_type && !current.content_type.toLowerCase().startsWith('image/')) ||
          (current.size !== undefined && current.size > MAX_ATTACHMENT_BYTES)) continue;
      try {
        const image = await discord.downloadAttachment(current.url);
        total += image.data.byteLength;
        if (total > MAX_MESSAGE_ATTACHMENT_BYTES) throw new MediaUnavailableError();
        files.push({ filename: expected.filename, data: image.data, contentType: image.contentType });
        fingerprints.push({ attachmentId: expected.attachmentId, sha256: await sha256(image.data) });
      } catch (error) {
        if (!(error instanceof AttachmentUnavailableError)) throw error;
      }
    }
    if (fingerprints.length) {
      // Reuse bytes already needed for delivery. One bounded update preserves
      // the exact source-ID mapping even when earlier attachments are missing.
      // A withdrawn/deleted quote must not gain metadata from an in-flight read.
      await store.run(`WITH fingerprints AS (
        SELECT json_extract(value,'$.attachmentId') AS attachment_id,json_extract(value,'$.sha256') AS content_sha256
        FROM json_each(?)
      ) UPDATE quote_media SET content_sha256=(
        SELECT f.content_sha256 FROM fingerprints f WHERE f.attachment_id=quote_media.attachment_id
      ) WHERE post_id=? AND attachment_id IN (SELECT attachment_id FROM fingerprints)
        AND content_sha256 IS NOT (SELECT f.content_sha256 FROM fingerprints f WHERE f.attachment_id=quote_media.attachment_id)
        AND EXISTS(SELECT 1 FROM posts p WHERE p.id=quote_media.post_id AND p.status<>'excluded')
        AND EXISTS(SELECT 1 FROM quote_sources q WHERE q.post_id=quote_media.post_id)`,
      [JSON.stringify(fingerprints),post.id]);
    }
  }
  if (!descriptor.content && !files.length) throw new MediaUnavailableError();
  return noMentions({
    postId: post.id, sourceAttachmentIds: descriptor.sourceAttachmentIds,
    ...(descriptor.content === undefined ? {} : { content: descriptor.content }),
    ...(files.length ? { files } : {}),
    flags: 4,
    ...(descriptor.replyTo ? { message_reference: { message_id: descriptor.replyTo, fail_if_not_exists: false } } : {}),
  });
}

/** Compatibility helper for bounded callers/tests. Production queues use planQuoteMessages and
 * prepareQuotePart individually so all of a multi-part quote's bytes are never retained at once. */
export async function prepareQuoteMessages(store: Store, discord: DiscordClient, post: PostRow, replyTo?: string): Promise<MessagePayload[]> {
  const descriptors = await planQuoteMessages(store, discord, post, replyTo);
  const parts: MessagePayload[] = [];
  for (const descriptor of descriptors) {
    try { parts.push(await prepareQuotePart(store, discord, post, descriptor)); }
    catch (error) { if (!(error instanceof MediaUnavailableError)) throw error; }
  }
  if (!parts.length) throw new MediaUnavailableError();
  return parts;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const result = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(result), value => value.toString(16).padStart(2, '0')).join('');
}

/** Persist only attachment identity, never the binary data or expiring CDN URLs. */
export async function attachmentManifest(payload: MessagePayload): Promise<QuoteAttachmentManifest[]> {
  return Promise.all((payload.files ?? []).map(async file => ({
    filename: safeAttachmentFilename(file.filename), size: file.data.byteLength, sha256: await sha256(file.data),
  })));
}

/** Empty text alone cannot identify a pure-image send after a network timeout. */
export async function matchesAttachmentManifest(discord: DiscordClient, message: DiscordMessage, manifest: QuoteAttachmentManifest[]): Promise<boolean> {
  const actual = message.attachments ?? [];
  if (actual.length !== manifest.length) return false;
  for (let index = 0; index < manifest.length; index++) {
    const expected = manifest[index]!;
    const attachment = actual[index]!;
    if (!/^[a-f0-9]{64}$/.test(expected.sha256) || !Number.isSafeInteger(expected.size) || expected.size <= 0 ||
        attachment.filename !== expected.filename || (attachment.size !== undefined && attachment.size !== expected.size) || !attachment.url) return false;
    try {
      const image = await discord.downloadAttachment(attachment.url);
      if (image.data.byteLength !== expected.size || await sha256(image.data) !== expected.sha256) return false;
    } catch (error) {
      if (error instanceof AttachmentUnavailableError) return false;
      throw error;
    }
  }
  return true;
}
