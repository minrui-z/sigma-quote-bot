import type { Env, TaskKind } from './types.ts';
import { Store, WorkLimit, safeError, type Bind } from './store.ts';
import { DiscordClient, DiscordError } from './discord/client.ts';
import { discordRateLimits } from './discord/rate-limits.ts';
import { queueRoleAudits } from './discord/roles.ts';
import { scanQuotes, collectQuotes } from './quotes/index.ts';
import { chatLeaseName, pollChatUnderLease, ChatRetryScheduled } from './chat.ts';
import { createVoteRuns, scanVotes, finishVoteRun } from './voting.ts';
import { curate, curationWork } from './curation.ts';
import { dispatch } from './outbox.ts';
import { recoverDrawResponses } from './draw-responses.ts';
import { d1PauseUntil } from './pause.ts';

export async function runTask(kind:TaskKind,env:Env,at?:number,channelId?:string):Promise<void> {
  const now=at??Date.now();
  if (d1PauseUntil(env,now)!==null) return;
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return;
  // D1 queries plus Discord requests and lock release stay below the free
  // per-invocation subrequest ceiling. https://developers.cloudflare.com/workers/platform/limits/
  const s=new Store(env.DB,kind==='chat'?38:kind==='quote_collect'||kind==='quote_scan'?35:32);
  const name=kind==='chat'?chatLeaseName(channelId):`task:${kind}`;
  // These positive probes use the existing pending/ready indexes. Check and
  // acquire in one statement, including when a reusable slot already exists.
  let work:[string,Bind[]]|undefined;
  if(kind==='curate')work=curationWork(now);
  // Most old messages are below threshold and have retry_at=0. The general
  // retry index would read every one of them to discover an empty queue.
  if(kind==='quote_collect')work=[`EXISTS(SELECT 1 FROM quote_candidates INDEXED BY quote_candidates_ready
    WHERE raw_count>=2 AND retry_at<=?)`,[now]];
  if(kind==='outbox')work=[`EXISTS(SELECT 1 FROM outbox WHERE status IN ('pending','uncertain','sending') AND next_at<=?)
    OR EXISTS(SELECT 1 FROM draw_responses WHERE status='pending' AND retry_at<=?)`,[now,now]];
  // Hold the same per-channel lease as direct chat callers before checking
  // maintenance; this also serializes polls across a rolling deployment.
  const owner=await s.lock(name,now,90_000,work);
  if(!owner)return;
  let settings:Record<string,string>={};
  try {
   settings=await s.settings();
   if(settings.maintenance_mode==='true') return;
   if(['chat','votes','outbox','quote_scan','quote_collect'].includes(kind)&&Number(settings.discord_retry_at||0)>now) return;
   const rateLimits=discordRateLimits(s,settings,at===undefined?Date.now:()=>at);
   // Quote jobs allow 35 D1 statements, one exceptional rate-limit write and one unlock.
   const maxRequests=kind==='chat'?9:kind==='quote_scan'||kind==='quote_collect'?13:14;
   const discord=new DiscordClient(env.DISCORD_BOT_TOKEN,{maxRequests,rateLimits});
   switch(kind) {
    case 'quote_scan': await scanQuotes(s,discord,settings,now,env.DISCORD_GUILD_ID);break;
    case 'quote_collect': await collectQuotes(s,discord,settings,now,env.DISCORD_GUILD_ID);break;
    case 'chat': await pollChatUnderLease(s,discord,settings,now,channelId,settings.bot_id||env.DISCORD_APPLICATION_ID);break;
    case 'votes': await createVoteRuns(s,now);await scanVotes(s,discord,now);await finishVoteRun(s,now);break;
    case 'curate': await curate(s,settings,now);break;
    case 'outbox':
     try {await recoverDrawResponses(s,discord,now);}
     catch(error) {
      if(error instanceof DiscordError && error.status===429) {
       if(error.isGlobalRateLimit) throw error;
      } else {
       console.warn('draw_recovery_failed',safeError(error));
       await s.alert('draw-recovery','抽籤紀錄還沒補齊，我晚點再試。',settings,now);
      }
     }
     await dispatch(s,discord,env,settings,now);break;
    case 'maintenance': await maintenance(s,now);break;
   }
  } catch(error) {
   if (!(error instanceof WorkLimit) && !(error instanceof ChatRetryScheduled)) {
    if(error instanceof DiscordError&&error.isGlobalRateLimit&&!error.rateLimitRecorded&&s.queries<s.maxQueries-3) await s.deferDiscord(now+error.retryAfterMs);
    console.warn(`task_${kind}_failed`,safeError(error));
    const label:Record<TaskKind,string>={quote_scan:'回掃金句',quote_collect:'確認金句',chat:'讀取聊天',votes:'同步投票',curate:'整理精選',outbox:'發送訊息',maintenance:'資料維護'};
    if (s.queries<s.maxQueries-2) await s.alert(`task-${kind}`,`${label[kind]}沒成功，我等一下再試。\n${safeError(error)}`,settings,now);
   }
  } finally {
   if(kind==='chat')await s.unlock(name,owner);
   else await s.releaseTaskSlot(name,owner);
  }
}
export async function maintenance(s:Store,now:number):Promise<void> {
 await queueRoleAudits(s,now);
 // Permanent XP totals live in members. Vote receipts remain to prevent future re-awards.
 await s.batch([
  ["DELETE FROM xp_events WHERE kind='chat' AND at<?",[now-7*86400000]],
  ['DELETE FROM ambient_messages WHERE at<?',[now-7*86400000]],
  ['DELETE FROM bubble_history WHERE at<? AND sent_at IS NOT NULL',[now-7*86400000]],
  ["DELETE FROM vote_seen WHERE run_id IN (SELECT id FROM vote_runs WHERE status IN ('complete','superseded') AND created_at<?)",[now-7*86400000]],
  ["DELETE FROM vote_tasks WHERE run_id IN (SELECT id FROM vote_runs WHERE status IN ('complete','superseded') AND created_at<?)",[now-7*86400000]],
  ["DELETE FROM vote_runs WHERE status IN ('complete','superseded') AND created_at<?",[now-7*86400000]],
  ['UPDATE quote_sources SET media_missing=0,media_retry_at=0 WHERE media_missing=1 AND media_retry_at<=?',[now]],
 ]);
}
