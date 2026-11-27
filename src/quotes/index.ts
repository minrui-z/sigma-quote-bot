import { DiscordError, type DiscordClient, type DiscordMessage } from '../discord/client.ts';
import { dayKey, weekKey } from '../domain/time.ts';
import { reactionScanFor, nextReactionPage, type ReactionScan } from '../domain/reaction-scan.ts';
import { Store, safeError, type Bind } from '../store.ts';
import { quoteExclusionReason } from './eligibility.ts';
export { hasDiscordMentions, quoteExclusionReason } from './eligibility.ts';

const WINDOW_MS = 90 * 86_400_000;
const DISCORD_EPOCH = 1_420_070_400_000n;
const compareIds = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
const upperSnowflake = (now: number) => ((BigInt(Math.floor(now) + 1) - DISCORD_EPOCH) << 22n).toString();

interface ImageReference { id: string; filename: string; content_type: string | null; size: number | null; position: number }
interface CandidateInput { id: string; channel: string; at: number; manual: number; raw: number; fingerprint: string }
interface ScanChannel {
 channel_id: string; round: number; upper_id: string | null; before_id: string | null;
 cutoff_at: number | null; round_started_at: number | null; failure_count: number;
}
interface Candidate {
 message_id: string; channel_id: string; original_at: number; manual: number;
 state: string; fingerprint: string; failure_count: number;
}

/** Only attached images are eligible. Embeds, stickers and videos are not copied. */
export function quoteImageReferences(message: DiscordMessage): ImageReference[] {
 return (message.attachments ?? []).flatMap((attachment, position) => {
  const image = attachment as typeof attachment & { content_type?: string; size?: number };
  if (!image.content_type?.toLowerCase().startsWith('image/') &&
      !(image.content_type === undefined && /\.(?:png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff?)$/iu.test(image.filename))) return [];
  return [{ id: image.id, filename: image.filename, content_type: image.content_type ?? null,
    size: Number.isFinite(image.size) ? image.size! : null, position }];
 });
}

function inputFor(message: DiscordMessage, now: number, manual: boolean): CandidateInput | null {
 const at = Date.parse(message.timestamp);
 if (!/^\d+$/u.test(message.id) || !message.channel_id || !message.author?.id || message.author.bot || message.webhook_id ||
     quoteExclusionReason(message) ||
     message.interaction || message.interaction_metadata || message.application_id ||
     (message.type !== undefined && message.type !== 0 && message.type !== 19) ||
     /^[!/]/u.test(message.content.normalize('NFKC').trim()) || !Number.isFinite(at) || at > now + 60_000 ||
     (!manual && at < now - WINDOW_MS) || (!message.content.trim() && !quoteImageReferences(message).length)) return null;
 const reactions = (message.reactions ?? []).filter(reaction => reaction.emoji.id || reaction.emoji.name);
 return { id: message.id, channel: message.channel_id, at, manual: manual ? 1 : 0,
  raw: reactions.reduce((sum, reaction) => sum + Math.max(0, reaction.count), 0),
  fingerprint: JSON.stringify(reactions.map(reaction => [reaction.emoji.id ?? reaction.emoji.name,
    reaction.count, reaction.count_details?.normal ?? null, reaction.count_details?.burst ?? 0]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))) };
}

/** Queue observations in a batch; no text, author name or attachment URL is stored. */
function candidateStatements(inputs: CandidateInput[], now: number): [string, Bind[]][] {
 const json = JSON.stringify(inputs);
 return [
  [`DELETE FROM quote_candidate_seen WHERE message_id IN (
    SELECT q.message_id FROM quote_candidates q JOIN json_each(?) j ON q.message_id=json_extract(j.value,'$.id')
    WHERE q.fingerprint<>json_extract(j.value,'$.fingerprint'))`, [json]],
  [`INSERT INTO quote_candidates(message_id,channel_id,original_at,discovered_at,observed_at,manual,raw_count,fingerprint)
    SELECT json_extract(j.value,'$.id'),json_extract(j.value,'$.channel'),json_extract(j.value,'$.at'),?,?,
      json_extract(j.value,'$.manual'),json_extract(j.value,'$.raw'),json_extract(j.value,'$.fingerprint')
    FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM chat_channels c WHERE c.channel_id=json_extract(j.value,'$.channel') AND c.enabled=1)
      AND NOT EXISTS(SELECT 1 FROM posts p WHERE p.id='discord:'||json_extract(j.value,'$.id'))
    ON CONFLICT(message_id) DO UPDATE SET observed_at=excluded.observed_at,manual=MAX(quote_candidates.manual,excluded.manual),
      raw_count=excluded.raw_count,fingerprint=excluded.fingerprint,
      state=CASE WHEN quote_candidates.fingerprint<>excluded.fingerprint THEN '{}' ELSE quote_candidates.state END,
      retry_at=CASE WHEN quote_candidates.fingerprint<>excluded.fingerprint THEN 0 ELSE quote_candidates.retry_at END
    WHERE quote_candidates.fingerprint<>excluded.fingerprint OR quote_candidates.raw_count<>excluded.raw_count
      OR quote_candidates.manual<excluded.manual`, [now, now, json]],
 ];
}

/** Backscans revisit the same 90 days. Only above-threshold observations can
 * start collection. A below-threshold observation still invalidates previous
 * verification in the same transaction that advances the history cursor.
 */
function historyCandidateStatements(inputs: CandidateInput[], now: number): [string, Bind[]][] {
 const eligible = inputs.filter(input => input.raw >= 2);
 const statements = eligible.length ? candidateStatements(eligible, now) : [];
 const quiet = inputs.filter(input => input.raw < 2);
 if (!quiet.length) return statements;

 // Probe the partial ready index first. With no ready candidates, SQLite
 // skips the page entirely. Otherwise probe at most 100 message IDs by PK.
 const observations = JSON.stringify(quiet.map(input => [input.id,input.raw,input.fingerprint]));
 const dropped = `SELECT q.message_id,j.value AS observation
   FROM json_each(CASE WHEN EXISTS(SELECT 1 FROM quote_candidates INDEXED BY quote_candidates_ready WHERE raw_count>=2)
     THEN ? ELSE '[]' END) j CROSS JOIN quote_candidates q
   WHERE q.message_id=json_extract(j.value,'$[0]') AND q.raw_count>=2`;
 statements.push([
  `WITH dropped AS (${dropped}) DELETE FROM quote_candidate_seen
   WHERE message_id IN (SELECT message_id FROM dropped)`, [observations],
 ],[
  `WITH dropped AS MATERIALIZED (${dropped})
   UPDATE quote_candidates AS q SET raw_count=json_extract(d.observation,'$[1]'),
     fingerprint=json_extract(d.observation,'$[2]'),state='{}',retry_at=0,observed_at=?
   FROM dropped d WHERE q.message_id=d.message_id`, [observations,now],
 ]);
 return statements;
}

/** Called for a newly read message or an administrator's validated same-guild link. */
export async function queueQuoteCandidate(store: Store, message: DiscordMessage, now: number, manual = false): Promise<boolean> {
 const input = inputFor(message, now, manual);
 if (!input) return false;
 const saved = await store.batch(candidateStatements([input], now));
 if (saved[1].meta.changes > 0) return true;
 // An unchanged observation intentionally performs no write. Re-submitting an
 // existing candidate is still accepted, but disabled/withdrawn sources are not.
 return !!await store.one(`SELECT q.message_id FROM quote_candidates q JOIN chat_channels c ON c.channel_id=q.channel_id
   WHERE q.message_id=? AND c.enabled=1 AND NOT EXISTS(SELECT 1 FROM posts WHERE id='discord:'||q.message_id)`, [message.id]);
}

function budget(store: Store, started: number, needed: number): boolean {
 return store.queries + needed <= Math.min(started + 35, store.maxQueries - 3);
}
function retryDelay(error: unknown, failureCount: number): number {
 return Math.max(error instanceof DiscordError ? error.retryAfterMs : 0,
  Math.min(3_600_000, 60_000 * 2 ** Math.min(6, failureCount)));
}

/** Three history pages total, fairly rotated across enabled channels. Each round
 * freezes its upper snowflake and 90-day cutoff; candidate receipt and cursor
 * advancement commit in one D1 transaction.
 */
export async function scanQuotes(store: Store, discord: DiscordClient, settings: Record<string, string>, now: number, _guildId: string): Promise<void> {
 if (settings.quote_enabled !== 'true' || Number(settings.discord_retry_at || 0) > now) return;
 const started = store.queries;
 if (!budget(store, started, 8)) return;
 await store.batch([
  ['INSERT OR IGNORE INTO quote_scan_channels(channel_id) SELECT channel_id FROM chat_channels INDEXED BY chat_channels_enabled WHERE enabled=1', []],
  ['DELETE FROM quote_candidates WHERE manual=0 AND original_at<?', [now - WINDOW_MS]],
 ]);
 const finished: string[] = [];
 for (let page = 0; page < 3 && budget(store, started, 8); page++) {
  // Only enabled channels take part in rotation. Probe their checkpoints by
  // primary key so a growing history of disabled channels stays off this path.
  const channel = await store.one<ScanChannel>(`SELECT q.* FROM chat_channels c INDEXED BY chat_channels_enabled
    CROSS JOIN quote_scan_channels q ON q.channel_id=c.channel_id
    WHERE c.enabled=1 AND q.retry_at<=? AND q.channel_id NOT IN(SELECT CAST(value AS TEXT) FROM json_each(?))
    ORDER BY q.last_polled_at,q.channel_id LIMIT 1`, [now, JSON.stringify(finished)]);
  if (!channel) return;
  try {
   if (channel.round_started_at === null) {
    channel.upper_id = upperSnowflake(now); channel.before_id = channel.upper_id;
    channel.cutoff_at = now - WINDOW_MS; channel.round_started_at = now;
    await store.run(`UPDATE quote_scan_channels SET upper_id=?,before_id=?,cutoff_at=?,round_started_at=? WHERE channel_id=?`,
      [channel.upper_id, channel.before_id, channel.cutoff_at, now, channel.channel_id]);
   }
   const messages = await discord.getMessages(channel.channel_id, { before: channel.before_id ?? channel.upper_id!, limit: 100 });
   if (messages.some(message => message.channel_id !== channel.channel_id)) throw new Error('Discord returned mismatched quote channel');
   const ids = messages.map(message => message.id).filter(id => /^\d+$/u.test(id)).sort(compareIds);
   const before = ids[0] ?? channel.before_id;
   const oldest = messages.reduce((at, message) => Math.min(at, Date.parse(message.timestamp) || Infinity), Infinity);
   const complete = messages.length < 100 || oldest < channel.cutoff_at!;
   if (messages.length && (!ids.length || (before && channel.before_id && compareIds(before, channel.before_id) >= 0))) {
    throw new Error('Discord quote pagination made no progress');
   }
   const inputs = messages.filter(message => Date.parse(message.timestamp) >= channel.cutoff_at! &&
    compareIds(message.id, channel.upper_id!) < 0).flatMap(message => {
      const input = inputFor(message, now, false); return input ? [input] : [];
    });
   const statements = historyCandidateStatements(inputs, now);
   statements.push([`UPDATE quote_scan_channels SET before_id=?,last_polled_at=?,retry_at=0,last_error=NULL,failure_count=0,
      round=round+?,round_started_at=CASE WHEN ?=1 THEN NULL ELSE round_started_at END,
      last_complete_at=CASE WHEN ?=1 THEN ? ELSE last_complete_at END WHERE channel_id=?`,
     [complete ? null : before, now, complete ? 1 : 0, complete ? 1 : 0, complete ? 1 : 0, now, channel.channel_id]]);
   await store.batch(statements);
   if (complete) finished.push(channel.channel_id);
  } catch (error) {
   if (budget(store, started, 2)) {
    await store.run('UPDATE quote_scan_channels SET last_error=?,failure_count=failure_count+1,last_polled_at=?,retry_at=? WHERE channel_id=?',
      [safeError(error), now, now + retryDelay(error, channel.failure_count), channel.channel_id]);
    if (error instanceof DiscordError && error.isGlobalRateLimit) {
     if (!error.rateLimitRecorded) await store.deferDiscord(now + error.retryAfterMs);
     return;
    }
   }
   finished.push(channel.channel_id);
  }
 }
}

/** Verify one candidate with one message read and at most two reaction-user pages.
 * Normal and burst users share the same (emoji,user) receipt. Partial receipts
 * cannot enter posts, vote scores or XP until every reaction page is complete.
 */
export async function collectQuotes(store: Store, discord: DiscordClient, settings: Record<string, string>, now: number, guildId: string): Promise<void> {
 if (settings.quote_enabled !== 'true' || Number(settings.discord_retry_at || 0) > now) return;
 const started = store.queries;
 if (!budget(store, started, 16)) return;
 const candidate = await store.one<Candidate>(`SELECT q.* FROM quote_candidates q JOIN chat_channels c ON c.channel_id=q.channel_id
   WHERE c.enabled=1 AND q.raw_count>=2 AND q.retry_at<=? AND (q.manual=1 OR q.original_at>=?)
     AND NOT EXISTS(SELECT 1 FROM posts p WHERE p.id='discord:'||q.message_id)
   ORDER BY q.manual DESC,q.discovered_at,q.message_id LIMIT 1`, [now, now - WINDOW_MS]);
 if (!candidate) return;
 try {
  const message = await discord.getMessage(candidate.channel_id, candidate.message_id);
  if (message.id !== candidate.message_id || message.channel_id !== candidate.channel_id) throw new Error('Discord returned mismatched quote identity');
  const current = inputFor(message, now, !!candidate.manual);
  if (!current || current.raw < 2) {
   await store.run('DELETE FROM quote_candidates WHERE message_id=?', [candidate.message_id]); return;
  }
  let state = JSON.parse(candidate.state) as Partial<ReactionScan>;
  if (!state.emojis || candidate.fingerprint !== current.fingerprint) {
   state = reactionScanFor(message);
   const initialized = await store.batch([
    [`DELETE FROM quote_candidate_seen WHERE message_id=? AND EXISTS(
      SELECT 1 FROM quote_candidates WHERE message_id=? AND fingerprint=?)`, [candidate.message_id, candidate.message_id, candidate.fingerprint]],
    ['UPDATE quote_candidates SET state=?,fingerprint=?,raw_count=?,last_error=NULL WHERE message_id=? AND fingerprint=?',
     [JSON.stringify(state), current.fingerprint, current.raw, candidate.message_id, candidate.fingerprint]],
   ]);
   if (!initialized[1].meta.changes) return;
  }
  let scan = state as ReactionScan;
  for (let page = 0; page < 2 && scan.index < scan.emojis.length; page++) {
   const emoji = scan.emojis[scan.index];
   const users = await discord.getReactionUsers(candidate.channel_id, candidate.message_id, emoji.emoji, scan.type, scan.after);
   const next = nextReactionPage(scan,users);
   const saved = await store.batch([
    [`INSERT OR IGNORE INTO quote_candidate_seen(message_id,emoji,user_id)
      SELECT ?,?,CAST(value AS TEXT) FROM json_each(?) WHERE EXISTS(
        SELECT 1 FROM quote_candidates WHERE message_id=? AND fingerprint=? AND state=?)`,
      [candidate.message_id, emoji.key, JSON.stringify(users.filter(user => !user.bot).map(user => user.id)), candidate.message_id, current.fingerprint, JSON.stringify(scan)]],
    ['UPDATE quote_candidates SET state=?,last_error=NULL,failure_count=0 WHERE message_id=? AND fingerprint=? AND state=?',
     [JSON.stringify(next), candidate.message_id, current.fingerprint, JSON.stringify(scan)]],
   ]);
   if (!saved[1].meta.changes) return;
   scan = next;
  }
  if (scan.index < scan.emojis.length) return;
  const count = await store.one<{ votes: number }>(`SELECT COUNT(v.user_id) AS votes FROM quote_candidates q
    LEFT JOIN quote_candidate_seen v ON v.message_id=q.message_id
    WHERE q.message_id=? AND q.fingerprint=? AND q.state=? GROUP BY q.message_id`,
    [candidate.message_id, current.fingerprint, JSON.stringify(scan)]);
  if (!count) return;
  if (count.votes < 2) { await store.run('DELETE FROM quote_candidates WHERE message_id=? AND fingerprint=? AND state=?',
    [candidate.message_id, current.fingerprint, JSON.stringify(scan)]); return; }
  const postId = `discord:${message.id}`;
  const historical = current.at < Number(settings.quote_cutover_at || now);
  const media = quoteImageReferences(message);
  const statements: [string, Bind[]][] = [
   [`INSERT OR IGNORE INTO posts(id,author,text,url,published_at,kind,first_seen,status,channel_id,delivered_at,week)
     SELECT ?,?,?,?,?, 'quote',?,'posted',?,?,? WHERE EXISTS(SELECT 1 FROM chat_channels WHERE channel_id=? AND enabled=1)
       AND EXISTS(SELECT 1 FROM quote_candidates WHERE message_id=? AND fingerprint=? AND state=?)`,
    [postId, message.author.id, message.content, `https://discord.com/channels/${guildId}/${candidate.channel_id}/${message.id}`,
     new Date(current.at).toISOString(), now, candidate.channel_id, now, weekKey(now), candidate.channel_id,
     candidate.message_id, current.fingerprint, JSON.stringify(scan)]],
   [`INSERT OR IGNORE INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
     SELECT ?,?,?,?,?,?,?,?,?,1 FROM posts WHERE id=? AND status<>'excluded'`,
    [postId, guildId, candidate.channel_id, message.id, message.author.id, message.author.global_name || message.author.username || message.author.id,
     current.at, now, historical ? 1 : 0, postId]],
   [`INSERT OR IGNORE INTO quote_media(post_id,attachment_id,filename,content_type,size,position)
     SELECT ?,json_extract(value,'$.id'),json_extract(value,'$.filename'),json_extract(value,'$.content_type'),
       json_extract(value,'$.size'),json_extract(value,'$.position') FROM json_each(?)
     WHERE EXISTS(SELECT 1 FROM quote_sources WHERE post_id=? AND collected_at=?)`, [postId, JSON.stringify(media), postId, now]],
   [`INSERT OR IGNORE INTO post_messages(message_id,post_id,channel_id,kind,sent_at)
     SELECT ?,?,?,'source',? FROM quote_sources WHERE post_id=? AND collected_at=?`, [message.id, postId, candidate.channel_id, current.at, postId, now]],
   [`INSERT OR IGNORE INTO scores(post_id,votes,synced_at)
     SELECT ?,?,? FROM quote_sources WHERE post_id=? AND collected_at=?`, [postId, count!.votes, now, postId, now]],
  ];
  if (historical) statements.push([
   `INSERT OR IGNORE INTO xp_events(id,user_id,kind,post_id,day,at,xp)
     SELECT 'vote:'||user_id||':'||?,user_id,'vote',?,?,?,0 FROM
       (SELECT DISTINCT user_id FROM quote_candidate_seen WHERE message_id=?)
     WHERE EXISTS(SELECT 1 FROM quote_sources WHERE post_id=? AND collected_at=? AND baseline_complete=1)`,
    [postId, postId, dayKey(now), now, message.id, postId, now],
  ]);
  statements.push(['DELETE FROM quote_candidates WHERE message_id=? AND fingerprint=? AND state=?',
    [candidate.message_id, current.fingerprint, JSON.stringify(scan)]]);
  await store.batch(statements);
 } catch (error) {
  if (!budget(store, started, 2)) return;
  if (error instanceof DiscordError && error.status === 404 && error.code === 10008) {
   await store.run('DELETE FROM quote_candidates WHERE message_id=?', [candidate.message_id]); return;
  }
  await store.run('UPDATE quote_candidates SET last_error=?,failure_count=failure_count+1,retry_at=? WHERE message_id=?',
    [safeError(error), now + retryDelay(error, candidate.failure_count), candidate.message_id]);
  if (error instanceof DiscordError && error.isGlobalRateLimit && !error.rateLimitRecorded) await store.deferDiscord(now + error.retryAfterMs);
 }
}
