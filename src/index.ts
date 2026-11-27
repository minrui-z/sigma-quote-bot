import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Env, TaskKind } from './types.ts';
import { safeError } from './store.ts';
import { handleRequest } from './http.ts';
import { runTask } from './tasks.ts';
import { d1PauseUntil } from './pause.ts';

/** https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/ */
export class Tasks extends WorkerEntrypoint<Env> {
 async run(kind:TaskKind,channelId?:string):Promise<void> {await runTask(kind,this.env,undefined,channelId);}
}
declare global {
 namespace Cloudflare {
  interface GlobalProps { mainModule: typeof import('./index.ts'); }
 }
}
export default {
 fetch:handleRequest,
 async scheduled(_event:ScheduledController,env:Env,ctx:ExecutionContext):Promise<void> {
  if (d1PauseUntil(env)!==null) return;
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return;
  ctx.waitUntil((async()=>{
   const tasks=env.TASKS??ctx.exports.Tasks;
   const channels=await env.DB.prepare('SELECT channel_id FROM chat_channels WHERE enabled=1 ORDER BY COALESCE(last_polled_at,0) LIMIT 24').all<{channel_id:string}>();
   const kinds:TaskKind[]=['quote_scan','quote_collect','votes'];
   if (new Date().getUTCMinutes()===0) kinds.push('maintenance');
   const results=await Promise.allSettled([
    ...kinds.map(kind=>tasks.run(kind)),
    ...channels.results.map(channel=>tasks.run('chat',channel.channel_id)),
   ]);
   results.forEach(result=>{if(result.status==='rejected') console.warn('scheduler_job_failed',safeError(result.reason));});
   // Deliver jobs created by this minute's scans without waiting for another cron tick.
   await tasks.run('curate');
   await tasks.run('outbox');
  })());
 },
} satisfies ExportedHandler<Env>;
