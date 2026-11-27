import { Store, type Bind } from './store.ts';
import { DiscordClient, DiscordError } from './discord/client.ts';
import { dayKey } from './domain/time.ts';
import { nextReactionPage, reactionScanFor, type ReactionScan } from './domain/reaction-scan.ts';

type Statement = [string, Bind[]];
type Voter = [emoji: string, userId: string];
interface LiveTask {
  message_id: string;
  post_id: string;
  channel_id: string;
  run_id: string;
  cycle: number;
  scan_cycle: number;
  state: string;
  revision: string;
  failures: number;
}

const pendingLive = "kind='live' AND status='pending' AND id GLOB 'live:v3:*'";

export async function createLiveVoteRun(s: Store, id: string, week: string, now: number): Promise<void> {
  // Empty pools and pools consisting solely of backed-off failures stay idle.
  await s.run(`INSERT OR IGNORE INTO vote_runs(id,week,kind,created_at)
    SELECT ?,?,'live',? WHERE NOT EXISTS(SELECT 1 FROM vote_runs WHERE kind='live' AND status='pending')
    AND NOT EXISTS(SELECT 1 FROM vote_runs WHERE kind='live' AND status='complete' AND created_at>=?)
    AND (EXISTS(SELECT 1 FROM live_vote_messages WHERE last_error IS NULL)
      OR EXISTS(SELECT 1 FROM live_vote_messages WHERE last_error IS NOT NULL AND retry_at<=?))`,
  [id, week, now, now, now]);
}

async function nextTask(s: Store, now: number): Promise<LiveTask | null> {
  // Compare at most two indexed queue heads. A repeatedly failing copy rotates
  // behind healthy copies and never requires sorting the full set of messages.
  return s.one<LiveTask>(`SELECT l.*,m.channel_id,r.id AS run_id,r.created_at AS cycle
    FROM vote_runs r CROSS JOIN live_vote_messages l ON l.message_id IN (
      COALESCE((SELECT h.message_id FROM live_vote_messages h INDEXED BY live_vote_due
        WHERE h.last_error IS NULL AND h.completed_cycle<r.created_at
        ORDER BY h.completed_cycle,h.touched_at,h.message_id LIMIT 1),''),
      COALESCE((SELECT f.message_id FROM live_vote_messages f INDEXED BY live_vote_retry
        WHERE f.last_error IS NOT NULL AND f.retry_at<=? AND f.completed_cycle<r.created_at
        ORDER BY f.retry_at,f.message_id LIMIT 1),'')
    ) CROSS JOIN post_messages m ON m.message_id=l.message_id
    WHERE r.status='pending' AND r.kind='live' AND r.id GLOB 'live:v3:*'
    ORDER BY l.touched_at,l.message_id LIMIT 1`, [now]);
}

// Fences an old worker that resumes after a new scan, withdrawal, or supersession.
// Every dependent statement verifies the unique token written by this very batch.
const canUpdate = `message_id=? AND revision=? AND completed_cycle<?
  AND EXISTS(SELECT 1 FROM vote_runs WHERE id=? AND status='pending' AND created_at=?)`;
const wrote = 'EXISTS(SELECT 1 FROM live_vote_messages WHERE message_id=? AND revision=?)';
function fence(task: LiveTask): Bind[] {
  return [task.message_id, task.revision, task.cycle, task.run_id, task.cycle];
}

async function checkpoint(s: Store, task: LiveTask, scan: ReactionScan | null, voters: Voter[],
  now: number, error?: unknown): Promise<void> {
  const token = crypto.randomUUID();
  const failed = error !== undefined;
  const retryAfter = failed ? Math.max(error instanceof DiscordError ? error.retryAfterMs : 0,
    Math.min(3600000,60000 * 2 ** Math.min(6,task.failures))) : 0;
  const message = failed ? (error instanceof DiscordError ? `Discord ${error.status}` : '讀取失敗，稍後重試') : null;
  const statements: Statement[] = [
    [`UPDATE live_vote_messages SET revision=?,scan_cycle=?,state=?,touched_at=?,last_error=?,retry_at=?,
      first_failed_at=CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(first_failed_at,?) END,
      failures=CASE WHEN ? IS NULL THEN 0 ELSE failures+1 END
      WHERE ${canUpdate}`, [token,task.cycle,JSON.stringify(scan ?? {}),now,message,failed?now+retryAfter:0,
      message,now,message,...fence(task)]],
  ];
  if (voters.length) statements.push([
    `INSERT OR IGNORE INTO live_vote_seen(message_id,cycle,emoji,user_id)
     SELECT ?,?,json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)
     WHERE ${wrote}`, [task.message_id,task.cycle,JSON.stringify(voters),task.message_id,token],
  ]);
  // Previous-cycle partial scans can exist if another copy was inaccessible
  // for a long time. Their users must never mix with the current snapshot.
  if (task.scan_cycle && task.scan_cycle !== task.cycle) statements.push([
    `DELETE FROM live_vote_seen WHERE message_id=? AND cycle<>? AND ${wrote}`,
    [task.message_id,task.cycle,task.message_id,token],
  ]);
  await s.batch(statements);
}

const observedVoters = `WITH observed(emoji,user_id) AS (
 SELECT emoji,user_id FROM live_vote_seen WHERE message_id=? AND cycle=?
 UNION SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)
)`;

async function complete(s: Store, task: LiveTask, voters: Voter[], now: number, deleted = false): Promise<void> {
  const token = crypto.randomUUID();
  const ownWrite = [task.message_id,token];
  const observed = [task.message_id,task.cycle,JSON.stringify(voters)];
  // A typical Discord copy fits in one call. Count those voters directly,
  // without materializing a row per user in D1. Only paginated scans merge
  // the last pages with the saved earlier pages.
  const statements: Statement[] = [
    [`${deleted ? '' : observedVoters} UPDATE live_vote_messages SET revision=?,completed_cycle=?,scan_cycle=0,
      state='{}',touched_at=?,retry_at=0,failures=0,last_error=NULL,first_failed_at=NULL,
      votes=${deleted ? '0' : '(SELECT COUNT(*) FROM observed)'} WHERE ${canUpdate}`,
    [...(deleted ? [] : observed),token,task.cycle,now,...fence(task)]],
  ];
  if (!deleted && (voters.length || task.scan_cycle===task.cycle)) {
    const day = dayKey(now);
    statements.push([
      `${observedVoters} INSERT OR IGNORE INTO xp_events(id,user_id,kind,post_id,day,at,xp)
       SELECT 'vote:'||v.user_id||':'||?,v.user_id,'vote',?,?,?,
         CASE WHEN COALESCE((SELECT SUM(x.xp) FROM xp_events x WHERE x.user_id=v.user_id AND x.day=? AND x.kind='vote'),0)<30 THEN 10 ELSE 0 END
       FROM (SELECT DISTINCT user_id FROM observed) v WHERE ${wrote}
         AND NOT EXISTS(SELECT 1 FROM quote_sources q WHERE q.post_id=? AND q.historical=1 AND q.baseline_complete=0)`,
      [...observed,task.post_id,task.post_id,day,now,day,...ownWrite,task.post_id],
    ]);
  }
  if (task.scan_cycle) statements.push([
    `DELETE FROM live_vote_seen WHERE message_id=? AND ${wrote}`,[task.message_id,...ownWrite],
  ]);
  statements.push(
    [`INSERT INTO scores(post_id,votes,synced_at)
      SELECT post_id,SUM(votes),? FROM live_vote_messages WHERE post_id=? AND enrolled_after<? AND ${wrote}
      GROUP BY post_id HAVING MIN(completed_cycle)=?
      ON CONFLICT(post_id) DO UPDATE SET votes=excluded.votes,synced_at=excluded.synced_at`,
    [now,task.post_id,task.cycle,...ownWrite,task.cycle]],
    [`UPDATE featured SET votes=s.votes FROM scores s WHERE featured.post_id=? AND s.post_id=featured.post_id
      AND featured.active=1 AND s.synced_at=? AND featured.votes<>s.votes AND ${wrote}`,
    [task.post_id,now,...ownWrite]],
  );
  await s.batch(statements);
}

export async function scanLiveVotes(s: Store, d: DiscordClient, now: number, maxMessages=2, maxPages=2): Promise<void> {
  let remainingPages = maxPages;
  for (let i=0; i<maxMessages && remainingPages>0; i++) {
    // Reserve a completion batch, error recovery, and finalizing a round.
    if (s.queries+9>s.maxQueries) return;
    const task = await nextTask(s,now);
    if (!task) return;
    const saved = task.scan_cycle===task.cycle && task.state!=='{}';
    let scan: ReactionScan | null = saved ? JSON.parse(task.state) as ReactionScan : null;
    const voters: Voter[] = [];
    try {
      if (!scan) scan = reactionScanFor(await d.getMessage(task.channel_id, task.message_id));
      while (scan.index<scan.emojis.length && remainingPages>0) {
        const emoji = scan.emojis[scan.index];
        remainingPages--;
        const users = await d.getReactionUsers(task.channel_id,task.message_id,emoji.emoji,scan.type,scan.after);
        const next = nextReactionPage(scan,users);
        for (const user of users) if (!user.bot) voters.push([emoji.key,user.id]);
        scan = next;
      }
    } catch (error) {
      // Only explicit Unknown Message is authoritative. All other Discord
      // failures preserve the published score and the scan's durable cursor.
      if (error instanceof DiscordError && error.status===404 && error.code===10008) {
        await complete(s,task,[],now,true);
        continue;
      }
      await checkpoint(s,task,scan,voters,now,error);
      if (error instanceof DiscordError && error.status===429 && !error.isGlobalRateLimit) continue;
      throw error;
    }
    if (scan.index<scan.emojis.length) await checkpoint(s,task,scan,voters,now);
    else await complete(s,task,voters,now);
  }
}

export async function finishLiveVoteRun(s: Store, now: number): Promise<void> {
  // A temporarily inaccessible copy gets a grace period. Once it is the only
  // remaining work and in backoff, other posts can start their next round.
  // The per-post publication barrier above keeps the affected score intact.
  await s.run(`UPDATE vote_runs AS r SET status='complete',completed_at=?
    WHERE ${pendingLive} AND r.created_at<=?
      AND NOT EXISTS(SELECT 1 FROM live_vote_messages l INDEXED BY live_vote_due
        WHERE l.last_error IS NULL AND l.completed_cycle<r.created_at)
      AND NOT EXISTS(SELECT 1 FROM live_vote_messages l INDEXED BY live_vote_retry
        WHERE l.last_error IS NOT NULL AND l.completed_cycle<r.created_at
        AND (l.retry_at<=? OR l.first_failed_at>?))`, [now,now,now,now-120000]);
}
