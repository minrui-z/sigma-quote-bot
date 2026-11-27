import type { Env } from './types.ts';
import { Store, safeError } from './store.ts';
import { DiscordClient, DiscordError } from './discord/client.ts';
import { discordRateLimits } from './discord/rate-limits.ts';
import { verifyDiscordSignature } from './discord/security.ts';
import { ADMIN_SUBCOMMANDS, BOT_DISPLAY_NAME } from './discord/commands.ts';
import { textMessage } from './discord/render.ts';
import { handleInteraction, type SigmaInteraction } from './interactions.ts';
import { deliverDrawResponse, type DrawResponse } from './draw-responses.ts';
import { d1PauseUntil, d1PauseMessage } from './pause.ts';
import { deliverImageDrawNow } from './outbox.ts';

interface Interaction extends SigmaInteraction { id: string; type: number; token: string; application_id?: string }
const json = (value: unknown, status = 200) => Response.json(value, { status });
export async function handleRequest(request: Request, env: Env, ctx: Pick<ExecutionContext, 'waitUntil'>, now=Date.now()): Promise<Response> {
 const url = new URL(request.url);
 if (url.pathname === '/health' && request.method === 'GET') return json({service:BOT_DISPLAY_NAME,ok:true});
 if (url.pathname !== '/interactions' || request.method !== 'POST') return new Response('Not found', {status:404});
 if (Number(request.headers.get('content-length') || 0)>65536) return new Response('Too large',{status:413});
 const raw = await request.text();
 if (raw.length>65536) return new Response('Too large',{status:413});
 const valid=await verifyDiscordSignature(env.DISCORD_PUBLIC_KEY||'',request.headers.get('x-signature-ed25519'),request.headers.get('x-signature-timestamp'),raw,now);
 if (!valid) return new Response('Invalid signature',{status:401});
 let interaction: Interaction;
 try { interaction=JSON.parse(raw) as Interaction; } catch { return new Response('Invalid JSON',{status:400}); }
 if (!interaction || typeof interaction!=='object' || Array.isArray(interaction)) return new Response('Invalid interaction',{status:400});
 if (interaction.type===1) return json({type:1});
 if (interaction.type!==2 || interaction.data?.name!=='sig') return json({type:4,data:textMessage('用 /sig 叫我就好。',true)});
 if (interaction.guild_id!==env.DISCORD_GUILD_ID || interaction.application_id!==env.DISCORD_APPLICATION_ID) return json({type:4,data:textMessage('這裡不能用，要在設定的伺服器執行。',true)});
 if (!interaction.id || !interaction.token) return new Response('Invalid interaction',{status:400});
 const pausedUntil=d1PauseUntil(env,now);
 if (pausedUntil!==null) return json({type:4,data:textMessage(d1PauseMessage(pausedUntil),true)});
 const command=interaction.data.options?.[0]?.name || '';
 const ephemeral=ADMIN_SUBCOMMANDS.has(command)||command==='說明'||command==='抽圖';
 // Acknowledge before any Discord REST calls. Tokens stay in this invocation, never in D1 or logs.
 ctx.waitUntil(completeInteraction(interaction,env,now));
 return json({type:5,data:{...(ephemeral?{flags:64}:{}),allowed_mentions:{parse:[],replied_user:false}}});
}
async function completeInteraction(interaction:Interaction,env:Env,now:number):Promise<void> {
 const store=new Store(env.DB,32);
 const isImageDraw=interaction.data?.options?.[0]?.name==='抽圖';
 // Reserve one of the 14 Discord requests for removing the private loading
 // response, even if image preparation or delivery exhausts its own allowance.
 const rateLimits=discordRateLimits(store);
 const discord=new DiscordClient(env.DISCORD_BOT_TOKEN,{maxRequests:isImageDraw?13:14,rateLimits});
 try {
  const receipt=await store.one<{id:string}>('INSERT OR IGNORE INTO interaction_receipts(id,received_at) VALUES (?,?) RETURNING id',[interaction.id,now]);
  const isDraw=interaction.data?.options?.[0]?.name==='抽籤';
  if (!receipt&&!isDraw&&!isImageDraw) return;
  if(isDraw) {
   const completed=await store.one<{status:string}>("SELECT status FROM draw_responses WHERE interaction_id=?",[interaction.id]);
   if(completed?.status==='sent') return;
  }
  const result=await handleInteraction(interaction,env,store,discord,now);
  if(isImageDraw) {
   const jobId=`image-draw:${interaction.id}`;
   const queued=await store.one<{id:string}>('SELECT id FROM outbox WHERE id=?',[jobId]);
   if(queued) {
    // The same durable job is attempted now and recovered by the scheduled
    // dispatcher only if needed. Never replace loading with a queue acknowledgement.
    await deliverImageDrawNow(store,discord,env,now,jobId);
    await removeImageDrawLoading(interaction,env,rateLimits);
    return;
   }
  }
  if(isDraw&&result.postId) {
   const intent=await store.one<DrawResponse>('SELECT * FROM draw_responses WHERE interaction_id=?',[interaction.id]);
   if(!intent) throw new Error('Missing draw response intent');
   await deliverDrawResponse(store,discord,env.DISCORD_APPLICATION_ID,interaction.token,intent,result);
   return;
  }
  await discord.editOriginalInteraction(env.DISCORD_APPLICATION_ID,interaction.token,result);
 } catch(error) {
  console.warn('interaction_failed',safeError(error));
  // Image results are ordinary channel messages, separate from this private
  // placeholder, so deleting it cannot erase an uncertain successful upload.
  if(isImageDraw) {await removeImageDrawLoading(interaction,env,rateLimits);return;}
  // Operational errors stay in logs. Remove only a loading placeholder; a
  // successfully delivered message must survive an uncertain storage result.
  try {
   const pending=await discord.getOriginalInteraction(env.DISCORD_APPLICATION_ID,interaction.token);
   if(Number(pending.flags??0)&128) await discord.deleteOriginalInteraction(env.DISCORD_APPLICATION_ID,interaction.token);
  } catch {console.warn('interaction_placeholder_cleanup_pending');}
 }
}
async function removeImageDrawLoading(interaction:Interaction,env:Env,rateLimits:ReturnType<typeof discordRateLimits>):Promise<void> {
 try {
  await new DiscordClient(env.DISCORD_BOT_TOKEN,{maxRequests:1,rateLimits}).deleteOriginalInteraction(env.DISCORD_APPLICATION_ID,interaction.token);
 } catch(error) {
  if(!(error instanceof DiscordError&&error.status===404)) console.warn('interaction_placeholder_cleanup_pending');
 }
}
