import { DiscordClient, DiscordError, type DiscordMessage } from './discord/client.ts';
import { dayKey } from './domain/time.ts';
import { isEligibleChat, normalizeChatText } from './domain/xp.ts';
import { rankKeywordMatches, type KeywordCandidate } from './domain/keywords.ts';
import { Store, safeError, type Bind } from './store.ts';
import { isBotMention, mentionStatement } from './mentions.ts';
import { queueQuoteCandidate } from './quotes/index.ts';
import { ambientMessageStatement } from './ambient.ts';

interface ChatChannel {
  channel_id: string;
  cursor: string | null;
  scan_before: string | null;
  scan_complete: number;
  failure_count: number;
  failure_since: number | null;
}

/** The failure was saved and has its own retry/notification policy. */
export class ChatRetryScheduled extends Error {
  constructor(error: DiscordError) { super(error.message, { cause: error }); }
}

const idCompare = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

/** Store IDs only until the complete older page is known. Discord always returns newest first.
 * https://docs.discord.com/developers/resources/message#get-channel-messages
 * before and after cannot be combined; filtering against the durable anchor is local.
 */
async function discover(store: Store, discord: DiscordClient, channel: ChatChannel): Promise<boolean> {
  let before = channel.scan_complete ? null : channel.scan_before;
  for (let page = 0; page < 3; page++) {
    if (store.queries + 4 > store.maxQueries) return false;
    const messages = await discord.getMessages(channel.channel_id,
      before ? { before, limit: 100 } : { after: channel.cursor!, limit: 100 });
    const ids = messages.map((message) => message.id).filter((id) => /^\d+$/u.test(id)).sort(idCompare);
    const pending = ids.filter((id) => idCompare(id, channel.cursor!) > 0);
    const complete = messages.length < 100 || ids.length === 0 || idCompare(ids[0], channel.cursor!) <= 0;
    const nextBefore = ids[0] ?? before;
    if (!pending.length && complete && page===0 && channel.scan_complete && channel.scan_before===null) return true;
    // Prevent a broken/repeated API page from silently skipping messages.
    if (!complete && before && nextBefore && idCompare(nextBefore, before) >= 0) throw new Error('Discord pagination made no progress');
    await store.batch([
      [`INSERT OR IGNORE INTO chat_pending(channel_id,message_id) SELECT ?,CAST(value AS TEXT) FROM json_each(?)`,
        [channel.channel_id, JSON.stringify(pending)]],
      ['UPDATE chat_channels SET scan_before=?,scan_complete=? WHERE channel_id=?',
        [complete ? null : nextBefore, complete ? 1 : 0, channel.channel_id]],
    ]);
    if (complete) return true;
    before = nextBefore;
  }
  return false;
}

async function candidates(store: Store): Promise<KeywordCandidate[]> {
  const rows = await store.all<{ post_id: string; word: string; votes: number; selected_at: number }>(`
    SELECT f.post_id,k.word,f.votes,f.selected_at
    FROM featured f JOIN keywords k ON k.post_id=f.post_id
    WHERE f.active=1 AND f.bubble_enabled=1 AND k.blocked=0`);
  const groups = new Map<string, KeywordCandidate>();
  for (const row of rows) {
    const group = groups.get(row.post_id) ?? { postId: row.post_id, keywords: [], votes: row.votes, selectedAt: row.selected_at };
    group.keywords = [...group.keywords, row.word];
    groups.set(row.post_id, group);
  }
  return [...groups.values()];
}

function canProcess(message: DiscordMessage, now: number): boolean {
  const timestamp = Date.parse(message.timestamp);
  return !message.author.bot && !message.webhook_id && !message.edited_timestamp
    && (message.type === undefined || message.type === 0 || message.type === 19)
    && Number.isFinite(timestamp) && timestamp <= now + 60_000
    && !/^[!/]/u.test(normalizeChatText(message.content));
}

async function processMessage(store: Store, message: DiscordMessage, available: readonly KeywordCandidate[], now: number, botId?: string, quoteEnabled = false, ambientEnabled = false): Promise<void> {
  if (quoteEnabled) await queueQuoteCandidate(store, message, now);
  if (!canProcess(message, now)) return;
  const at = Date.parse(message.timestamp);
  const statements: [string, Bind[]][] = [];
  if (isEligibleChat(message.content)) {
    const day = dayKey(at);
    // A single INSERT computes the daily cap under SQLite's write transaction.
    // Message IDs prevent retries from awarding twice. Content may repeat;
    // leaving hash NULL avoids content-based uniqueness and stores no chat text.
    statements.push([`INSERT OR IGNORE INTO xp_events(id,user_id,kind,day,at,xp)
      SELECT ?,?,'chat',?,?,CASE
        WHEN COALESCE((SELECT SUM(xp) FROM xp_events WHERE user_id=? AND kind='chat' AND day=?),0)<=95
        THEN 5 ELSE 0 END`,
    [`chat:${message.id}`, message.author.id, day, at, message.author.id, day]]);
  }
  if (isBotMention(message, botId)) {
    statements.push(mentionStatement(message, now));
  } else if (now - at <= 300_000) {
    const winner = rankKeywordMatches(message.content, available)[0];
    if (winner) {
      // D1 batch commits the per-message record and durable send job together.
      // https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
      statements.push([
        `INSERT OR IGNORE INTO bubble_history(message_id,channel_id,post_id,at)
         SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM featured WHERE post_id=? AND active=1 AND bubble_enabled=1)`,
        [message.id, message.channel_id, winner.postId, now, winner.postId],
      ], [
        `INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
         SELECT ?,'bubble',channel_id,json_object('postId',post_id,'replyTo',message_id),?,?
         FROM bubble_history WHERE message_id=?`,
        [`bubble:${message.id}`, now, now, message.id],
      ]);
    }
  }
  // Existing direct replies take precedence when this message also crosses the
  // shared ambient threshold. The trigger sees these intents in the same batch.
  if(ambientEnabled) {
    const ambient=ambientMessageStatement(message,now);
    if(ambient) statements.push(ambient);
  }
  if (statements.length) await store.batch(statements);
}

async function advance(store: Store, channelId: string, messageId: string): Promise<void> {
  await store.batch([
    [`UPDATE chat_channels SET cursor=CASE
       WHEN cursor IS NULL OR length(cursor)<length(?) OR (length(cursor)=length(?) AND cursor<?) THEN ? ELSE cursor END
       WHERE channel_id=?`, [messageId, messageId, messageId, messageId, channelId]],
    ['DELETE FROM chat_pending WHERE channel_id=? AND message_id=?', [channelId, messageId]],
  ]);
}

async function readChannel(store: Store, discord: DiscordClient, channel: ChatChannel, now: number, botId?: string, quoteEnabled = false, ambientEnabled = false): Promise<void> {
  if (channel.cursor === null) {
    const latest = await discord.getMessages(channel.channel_id, { limit: 1 });
    // Empty channels use a time snowflake to avoid reading messages from before enablement.
    const baseline = latest[0]?.id ?? ((BigInt(now) - 1_420_070_400_000n) << 22n).toString();
    await store.batch([
      ['UPDATE chat_channels SET cursor=?,scan_before=NULL,scan_complete=1 WHERE channel_id=?', [baseline, channel.channel_id]],
      ['DELETE FROM chat_pending WHERE channel_id=?', [channel.channel_id]],
    ]);
    return;
  }
  const pending = await store.one<{ message_id: string }>('SELECT message_id FROM chat_pending WHERE channel_id=? LIMIT 1', [channel.channel_id]);
  if ((!pending || !channel.scan_complete) && !(await discover(store, discord, channel))) return;
  const messages = await store.all<{ message_id: string }>(`SELECT message_id FROM chat_pending WHERE channel_id=?
    ORDER BY length(message_id),message_id LIMIT 4`, [channel.channel_id]);
  if (!messages.length) return;
  const available = await candidates(store);
  for (const row of messages) {
    // Leave room for recording a failure or clearing a recovered incident.
    if (store.queries + 10 > store.maxQueries) break;
    let message: DiscordMessage;
    try {
      message = await discord.getMessage(channel.channel_id, row.message_id);
    } catch (error) {
      // Only an explicitly deleted message can be skipped. Permission/rate/network errors retain progress.
      if (error instanceof DiscordError && error.status === 404 && error.code === 10008) {
        await advance(store, channel.channel_id, row.message_id);
        continue;
      }
      throw error;
    }
    if (message.id !== row.message_id || message.channel_id !== channel.channel_id) throw new Error('Discord returned mismatched message identity');
    await processMessage(store, message, available, now, botId, quoteEnabled, ambientEnabled);
    await advance(store, channel.channel_id, row.message_id);
  }
}

/** One channel per invocation; the scheduler can invoke this separately for every enabled channel. */
export async function pollChat(store: Store, discord: DiscordClient, settings: Record<string, string>, now: number, channelId?: string, botId = settings.bot_id): Promise<void> {
  if (store.queries + 12 > store.maxQueries) return;
  const lockName = chatLeaseName(channelId);
  const owner = await store.lock(lockName, now, 90_000);
  if (!owner) return;
  try {
    await pollChatUnderLease(store,discord,settings,now,channelId,botId);
  } finally {
    await store.unlock(lockName,owner);
  }
}

export const chatLeaseName = (channelId?: string) => channelId ? `chat:poll:${channelId}` : 'chat:poll';

/** Both the scheduler and direct polls enter this function holding chatLeaseName(channelId). */
export async function pollChatUnderLease(store: Store, discord: DiscordClient, settings: Record<string, string>, now: number, channelId?: string, botId = settings.bot_id): Promise<void> {
  let channel: ChatChannel | null = null;
  try {
    channel = await store.one<ChatChannel>(`SELECT channel_id,cursor,scan_before,scan_complete,failure_count,failure_since FROM chat_channels
      WHERE enabled=1 AND next_retry_at<=? AND (? IS NULL OR channel_id=?)
      ORDER BY COALESCE(last_polled_at,0),channel_id LIMIT 1`, [now, channelId ?? null, channelId ?? null]);
    if (!channel) return;
    await readChannel(store, discord, channel, now, botId, settings.quote_enabled === 'true', settings.ambient_enabled === 'true');
    const recovered: [string, Bind[]][] = [
      ['UPDATE chat_channels SET last_polled_at=?,last_error=NULL,failure_count=0,failure_since=NULL,next_retry_at=0,last_success_at=? WHERE channel_id=?', [now,now, channel.channel_id]],
    ];
    if (channel.failure_since !== null) recovered.push([
      "UPDATE outbox SET status='cancelled' WHERE id=? AND status='pending'",
      [`notice:chat-unavailable:${channel.channel_id}:${channel.failure_since}`],
    ]);
    await store.batch(recovered);
  } catch (error) {
    if (channel && error instanceof DiscordError && error.status === 429 && !error.isGlobalRateLimit) {
      await store.run('UPDATE chat_channels SET last_polled_at=?,last_error=?,next_retry_at=? WHERE channel_id=?',
        [now,safeError(error),now+error.retryAfterMs,channel.channel_id]);
      return;
    }
    if (channel && error instanceof DiscordError && error.status >= 500 && error.status < 600) {
      const delay = Math.max(error.retryAfterMs, Math.min(300_000, 60_000 * 2 ** Math.min(channel.failure_count, 3)));
      const failure = await store.one<{ failure_count: number; failure_since: number }>(
        `UPDATE chat_channels SET last_polled_at=?,last_error=?,failure_count=failure_count+1,
         failure_since=COALESCE(failure_since,?),next_retry_at=? WHERE channel_id=?
         RETURNING failure_count,failure_since`, [now,safeError(error), now, now + delay, channel.channel_id]);
      const notifyChannel = settings.admin_channel || settings.featured_channel || settings.post_channel;
      if (failure && notifyChannel && failure.failure_count >= 3 && now - failure.failure_since >= 180_000) {
        await store.enqueue(`notice:chat-unavailable:${channel.channel_id}:${failure.failure_since}`, 'notice', notifyChannel, {
          message: `<#${channel.channel_id}> 的聊天一直讀不到，我晚點再試。（Discord ${error.status}）`,
          chatChannelId: channel.channel_id, chatFailureSince: failure.failure_since,
        }, now);
      }
      console.warn('chat_retry_scheduled', { channel: channel.channel_id, status: error.status, failures: failure?.failure_count, retryAt: now + delay });
      throw new ChatRetryScheduled(error);
    }
    if (channel && store.queries < store.maxQueries) {
      await store.run('UPDATE chat_channels SET last_polled_at=?,last_error=? WHERE channel_id=?', [now,safeError(error), channel.channel_id]);
    }
    throw error;
  }
}
