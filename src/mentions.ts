import type { DiscordMessage } from './discord/client.ts';
import { normalizeChatText } from './domain/xp.ts';
import type { Bind, Store } from './store.ts';

/** Use Discord's resolved mentions, not text that only looks like a tag (e.g. code).
 * https://docs.discord.com/developers/resources/message#message-object-message-structure
 */
export function isBotMention(message: DiscordMessage, botId: string | undefined): boolean {
  return !!botId && message.author.id !== botId && !message.author.bot && !message.webhook_id
    && !message.edited_timestamp && (message.type === undefined || message.type === 0 || message.type === 19)
    && !/^[!/]/u.test(normalizeChatText(message.content))
    && !!message.mentions?.some(user => user.id === botId);
}

/** Persist the random choice with the send intent. Replays never reroll or send twice.
 * No chat body is stored and historical catch-up must not award chat XP.
 */
export function mentionStatement(message: Pick<DiscordMessage, 'id' | 'channel_id'>, now: number): [string, Bind[]] {
  return [`INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
    SELECT ?,'mention',?,json_object('replyTo',?,'postId',(
      SELECT p.id FROM posts p JOIN quote_sources q ON q.post_id=p.id
      WHERE p.status<>'excluded' AND q.media_missing=0
      ORDER BY RANDOM() LIMIT 1
    ),'message','我現在沒東西能回。'),?,?
    WHERE NOT EXISTS(SELECT 1 FROM outbox WHERE channel_id=?
      AND json_extract(payload,'$.replyTo')=? AND status<>'cancelled')`,
    [`mention:${message.id}`, message.channel_id, message.id, now, now, message.channel_id, message.id]];
}

export async function queueMention(store: Store, message: DiscordMessage, botId: string, now: number): Promise<boolean> {
  if (!isBotMention(message, botId) || !Number.isFinite(Date.parse(message.timestamp)) || Date.parse(message.timestamp) > now + 60_000) return false;
  const [sql, args] = mentionStatement(message, now);
  return !!(await store.run(sql, args)).meta.changes;
}
