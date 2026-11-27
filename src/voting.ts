import { Store, type Bind } from './store.ts';
import type { VoteTask } from './types.ts';
import { DiscordClient, DiscordError } from './discord/client.ts';
import { dayKey, weekKey } from './domain/time.ts';
import { reactionScanFor, nextReactionPage, type ReactionScan } from './domain/reaction-scan.ts';
import { createLiveVoteRun, scanLiveVotes, finishLiveVoteRun } from './live-voting.ts';

export async function createVoteRuns(s: Store, now: number): Promise<void> {
  const week = weekKey(now);
  // Seek to each earlier week in posts_week. A settled week needs only one
  // lookup even if it contains hundreds of posts.
  const old = await s.one<{ week: string }>(`WITH RECURSIVE weeks(week) AS (
    SELECT MIN(week) FROM posts WHERE week<?
    UNION ALL
    SELECT (SELECT MIN(p.week) FROM posts p WHERE p.week>weeks.week AND p.week<?)
    FROM weeks WHERE week IS NOT NULL
  ) SELECT week FROM weeks WHERE week IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM weekly_results w WHERE w.week=weeks.week)
    AND EXISTS(SELECT 1 FROM posts p WHERE p.week=weeks.week AND p.status<>'excluded'
      AND EXISTS(SELECT 1 FROM post_messages m WHERE m.post_id=p.id))
    ORDER BY week LIMIT 1`, [week,week]);
  if (old) await createCloseRun(s, old.week, now);
  // Lifetime totals span weeks. The Monday close has its own copy set and
  // never invalidates a live Discord pagination cursor.
  const pending = await s.one("SELECT id FROM vote_runs WHERE status='pending' AND kind='live' LIMIT 1");
  if (!pending) await createLiveVoteRun(s, `live:v3:${week}:${Math.floor(now / 60000)}`, week, now);
}

async function createCloseRun(s: Store, week: string, now: number): Promise<void> {
  const id = `close:v2:${week}`;
  await s.batch([
    [`INSERT OR IGNORE INTO vote_runs(id,week,kind,created_at) VALUES(?,?,'close',?)`, [id, week, now]],
    [`INSERT OR IGNORE INTO vote_tasks(run_id,message_id,post_id,updated_at)
      SELECT ?,m.message_id,p.id,? FROM post_messages m JOIN posts p ON p.id=m.post_id
      WHERE p.status<>'excluded' AND p.week=? AND m.sent_at<(unixepoch(?||'T00:00:00+08:00')+604800)*1000
        AND EXISTS(SELECT 1 FROM vote_runs WHERE id=? AND status='pending')`, [id, now, week, week, id]],
  ]);
}

/** At most two messages and two reaction-user pages per invocation; all cursors are durable. */
export async function scanVotes(s: Store, d: DiscordClient, now: number): Promise<void> {
  let pages = 2;
  for (let messages = 0; messages < 2 && pages > 0; messages++) {
    // Leave enough room to finalize a weekly snapshot and report a failed request.
    if (s.queries > s.maxQueries - 20) return;
    // Give weekly snapshots and any legacy drain priority. Retrying a failed
    // weekly copy only after its retry deadline leaves time for live work.
    const task = await s.one<VoteTask>(`SELECT t.*,m.channel_id,r.week,r.kind FROM vote_runs r
      CROSS JOIN vote_tasks t ON t.rowid=(
        SELECT h.rowid FROM vote_tasks h WHERE h.run_id=r.id AND h.done=0
          AND (h.last_error IS NULL OR (h.updated_at<=? AND h.retry_at<=?))
          AND EXISTS(SELECT 1 FROM post_messages source WHERE source.message_id=h.message_id)
        ORDER BY h.updated_at,h.message_id LIMIT 1)
      JOIN post_messages m ON m.message_id=t.message_id
      WHERE r.status='pending' AND r.id NOT GLOB 'live:v3:*'
      ORDER BY CASE r.kind WHEN 'close' THEN 0 ELSE 1 END,t.updated_at,t.message_id LIMIT 1`, [now-60_000,now]);
    if (!task) {
      await scanLiveVotes(s,d,now,2-messages,pages);
      return;
    }
    let initialSnapshot: string | null = null;
    try {
      let scan = JSON.parse(task.state) as Partial<ReactionScan>;
      if (!scan.emojis) {
        const message = await d.getMessage(task.channel_id, task.message_id);
        scan = reactionScanFor(message);
        // The first reaction page commits the cursor with its receipts. A
        // zero-reaction message commits the empty snapshot at completion.
        initialSnapshot = JSON.stringify(scan);
      }
      let state = scan as ReactionScan;
      while (pages > 0 && state.index < state.emojis.length) {
        const emoji = state.emojis[state.index];
        pages--;
        const users = await d.getReactionUsers(task.channel_id, task.message_id, emoji.emoji, state.type, state.after);
        const ids = users.filter(user => !user.bot).map(user => user.id);
        const next = nextReactionPage(state,users);
        await s.batch([
          [`INSERT OR IGNORE INTO vote_seen(run_id,message_id,post_id,emoji,user_id)
            SELECT ?,?,?,?,value FROM json_each(?) WHERE EXISTS(
              SELECT 1 FROM vote_tasks t JOIN vote_runs r ON r.id=t.run_id JOIN posts p ON p.id=t.post_id
              WHERE t.run_id=? AND t.message_id=? AND t.done=0 AND r.status='pending' AND p.status<>'excluded')`,
          [task.run_id, task.message_id, task.post_id, emoji.key, JSON.stringify(ids), task.run_id, task.message_id]],
          [`UPDATE vote_tasks SET state=?,updated_at=?,last_error=NULL,retry_at=0 WHERE run_id=? AND message_id=? AND done=0`,
            [JSON.stringify(next), now, task.run_id, task.message_id]],
        ]);
        state = next;
      }
      if (state.index < state.emojis.length) return;
      const statements: [string, Bind[]][] = [
        [`UPDATE vote_tasks SET done=1,votes=(SELECT COUNT(*) FROM vote_seen v WHERE v.run_id=? AND v.message_id=?),
          state=?,updated_at=?,last_error=NULL,retry_at=0 WHERE run_id=? AND message_id=? AND done=0
            AND EXISTS(SELECT 1 FROM posts WHERE id=vote_tasks.post_id AND status<>'excluded')
            AND EXISTS(SELECT 1 FROM vote_runs WHERE id=vote_tasks.run_id AND status='pending')`,
          [task.run_id, task.message_id, JSON.stringify(state), now, task.run_id, task.message_id]],
        [`INSERT OR IGNORE INTO xp_events(id,user_id,kind,post_id,day,at,xp)
          SELECT 'vote:'||v.user_id||':'||?,v.user_id,'vote',?,?,?,
            CASE WHEN COALESCE((SELECT SUM(x.xp) FROM xp_events x WHERE x.user_id=v.user_id AND x.day=? AND x.kind='vote'),0)<30 THEN 10 ELSE 0 END
          FROM (SELECT DISTINCT user_id FROM vote_seen WHERE run_id=? AND message_id=?) v
          WHERE EXISTS(SELECT 1 FROM posts WHERE id=? AND status<>'excluded')
            -- A historical quote's initial reaction scan must establish its XP=0 receipts first.
            AND NOT EXISTS(SELECT 1 FROM quote_sources q WHERE q.post_id=? AND q.historical=1 AND q.baseline_complete=0)
            AND EXISTS(SELECT 1 FROM vote_tasks t JOIN vote_runs r ON r.id=t.run_id
              WHERE t.run_id=? AND t.message_id=? AND t.done=1 AND r.status='pending')`,
          [task.post_id, task.post_id, dayKey(now), now, dayKey(now), task.run_id, task.message_id, task.post_id, task.post_id, task.run_id, task.message_id]],
      ];
      if (task.kind === 'live') statements.push(...publishLivePost(task.run_id, task.post_id, task.week, now));
      await s.batch(statements);
    } catch (error) {
      // Discord's explicit Unknown Message establishes deletion. Keep its mapping
      // for history, discard any partial pages, and count this copy as zero.
      // https://docs.discord.com/developers/topics/opcodes-and-status-codes#json-json-error-codes
      if (error instanceof DiscordError && error.status === 404 && error.code === 10008) {
        const statements: [string, Bind[]][] = [
          [`DELETE FROM vote_seen WHERE run_id=? AND message_id=? AND EXISTS(
            SELECT 1 FROM vote_tasks t JOIN vote_runs r ON r.id=t.run_id
            WHERE t.run_id=vote_seen.run_id AND t.message_id=vote_seen.message_id AND t.done=0 AND r.status='pending')`,
            [task.run_id, task.message_id]],
          [`UPDATE vote_tasks SET done=1,votes=0,state=?,updated_at=?,last_error=NULL,retry_at=0
            WHERE run_id=? AND message_id=? AND done=0
              AND EXISTS(SELECT 1 FROM vote_runs WHERE id=vote_tasks.run_id AND status='pending')`,
            [JSON.stringify({ emojis: [], index: 0, type: 0 }), now, task.run_id, task.message_id]],
        ];
        if (task.kind === 'live') statements.push(...publishLivePost(task.run_id, task.post_id, task.week, now));
        await s.batch(statements);
        continue;
      }
      // Permissions, unknown failures and other 404 responses preserve the old tally.
      // On a first-page failure the snapshot stays resumable. If an earlier
      // page already committed, preserve its cursor even after a lost response.
      const retryAt=now+Math.max(60_000,error instanceof DiscordError?error.retryAfterMs:0);
      await s.run(`UPDATE vote_tasks SET last_error=?,updated_at=?,retry_at=?,
        state=CASE WHEN state='{}' THEN COALESCE(?,state) ELSE state END
        WHERE run_id=? AND message_id=? AND done=0`,
        [error instanceof DiscordError ? `Discord ${error.status}` : '讀取失敗，稍後重試', now, retryAt, initialSnapshot, task.run_id, task.message_id]);
      if (error instanceof DiscordError && error.status===429 && !error.isGlobalRateLimit) continue;
      throw error;
    }
  }
}

/** Publish one post only after all of its copies in this snapshot have been read. */
function publishLivePost(runId: string, postId: string, week: string, now: number): [string, Bind[]][] {
  return [
    [`INSERT INTO scores(post_id,votes,synced_at)
      SELECT t.post_id,SUM(COALESCE(t.votes,0)),? FROM vote_tasks t JOIN posts p ON p.id=t.post_id
      WHERE t.run_id=? AND t.post_id=? AND p.status<>'excluded'
        AND EXISTS(SELECT 1 FROM vote_runs WHERE id=t.run_id AND status='pending' AND kind='live')
        AND NOT EXISTS(SELECT 1 FROM vote_tasks incomplete WHERE incomplete.run_id=t.run_id AND incomplete.post_id=t.post_id AND incomplete.done=0)
      GROUP BY t.post_id ON CONFLICT(post_id) DO UPDATE SET votes=excluded.votes,synced_at=excluded.synced_at`, [now, runId, postId]],
    [`UPDATE featured SET votes=(SELECT votes FROM scores WHERE scores.post_id=featured.post_id)
      WHERE post_id=? AND active=1 AND EXISTS(SELECT 1 FROM scores WHERE scores.post_id=featured.post_id)
        AND EXISTS(SELECT 1 FROM posts WHERE id=featured.post_id AND status<>'excluded')`, [postId]],
  ];
}

const snapshotReady = `NOT EXISTS(SELECT 1 FROM vote_tasks t WHERE t.run_id=r.id AND t.done=0)
    AND (r.kind<>'close' OR NOT EXISTS(SELECT 1 FROM post_messages m JOIN posts p ON p.id=m.post_id
      WHERE p.status<>'excluded' AND p.week=r.week AND m.sent_at<(unixepoch(r.week||'T00:00:00+08:00')+604800)*1000
        AND NOT EXISTS(SELECT 1 FROM vote_tasks t WHERE t.run_id=r.id AND t.message_id=m.message_id)))
    AND (r.kind<>'close' OR NOT EXISTS(SELECT 1 FROM outbox o WHERE o.status IN ('sending','uncertain')
      AND (o.kind='post' OR EXISTS(SELECT 1 FROM posts p WHERE p.id=json_extract(o.payload,'$.postId') AND p.week=r.week AND p.status<>'excluded'))
      AND o.attempted_at>=unixepoch(r.week||'T00:00:00+08:00')*1000
      AND o.attempted_at<(unixepoch(r.week||'T00:00:00+08:00')+604800)*1000))
    AND (r.kind<>'close' OR NOT EXISTS(SELECT 1 FROM draw_responses d JOIN posts p ON p.id=d.post_id
      WHERE d.status='pending' AND p.status<>'excluded' AND (p.week IS NULL OR p.week>=r.week)
        AND d.requested_at>=unixepoch(r.week||'T00:00:00+08:00')*1000
        AND d.requested_at<(unixepoch(r.week||'T00:00:00+08:00')+604800)*1000))`;

export async function finishVoteRun(s: Store, now: number): Promise<void> {
  const run = await s.one<{ id: string; week: string; kind: 'live' | 'close' }>(`SELECT r.* FROM vote_runs r WHERE r.status='pending' AND r.id NOT GLOB 'live:v3:*'
    AND ${snapshotReady}
    ORDER BY CASE r.kind WHEN 'close' THEN 0 ELSE 1 END,r.created_at LIMIT 1`);
  if (!run) {
    await finishLiveVoteRun(s,now);
    return;
  }
  if (run.kind==='live') {
    await s.run("UPDATE vote_runs SET status='complete',completed_at=? WHERE id=? AND status='pending'",[now,run.id]);
    return;
  }
  // The initial SELECT only chooses a candidate. Another worker can recover a
  // pre-boundary copy before this transaction. Claim the result under the same
  // readiness check that protects publishing it. Only its pending owner may
  // update the hall and close the run; a concurrent finisher simply does nothing.
  const ownsResult = `EXISTS(SELECT 1 FROM vote_runs owner JOIN weekly_results w
    ON w.week=owner.week AND w.run_id=owner.id WHERE owner.id=? AND owner.status='pending')`;
  await s.batch([
    [`INSERT OR IGNORE INTO weekly_results(week,settled_at,run_id)
      SELECT r.week,?,r.id FROM vote_runs r WHERE r.id=? AND r.status='pending' AND ${snapshotReady}`,[now,run.id]],
    [`UPDATE featured SET votes=(SELECT votes FROM scores WHERE scores.post_id=featured.post_id)
      WHERE active=1 AND post_id IN (SELECT post_id FROM vote_tasks WHERE run_id=?)
        AND EXISTS(SELECT 1 FROM scores WHERE scores.post_id=featured.post_id)
        AND EXISTS(SELECT 1 FROM posts WHERE id=featured.post_id AND status<>'excluded')
        AND ${ownsResult}`, [run.id,run.id]],
    [`WITH totals AS (
      SELECT t.post_id,SUM(COALESCE(t.votes,0)) AS votes FROM vote_tasks t JOIN posts p ON p.id=t.post_id
      WHERE t.run_id=? AND p.status<>'excluded' AND p.week=? GROUP BY t.post_id
    ) INSERT OR IGNORE INTO weekly_winners(week,post_id,votes,selected_at)
      SELECT ?,post_id,votes,? FROM totals WHERE votes>0 AND votes=(SELECT MAX(votes) FROM totals)
        AND ${ownsResult}`, [run.id,run.week,run.week,now,run.id]],
    [`INSERT OR IGNORE INTO featured(post_id,week,votes,selected_at)
      SELECT w.post_id,w.week,COALESCE(sc.votes,w.votes),w.selected_at
      FROM weekly_winners w JOIN posts p ON p.id=w.post_id LEFT JOIN scores sc ON sc.post_id=w.post_id
      WHERE w.week=? AND p.status<>'excluded' AND ${ownsResult}`, [run.week,run.id]],
    [`UPDATE vote_runs SET status='complete',completed_at=? WHERE id=? AND ${ownsResult}`,[now,run.id,run.id]],
  ]);
}
