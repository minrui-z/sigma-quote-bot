import { DiscordClient, type DiscordRole, type MessagePayload } from './discord/client.ts';
import { ADMIN_SUBCOMMANDS, BOT_DISPLAY_NAME } from './discord/commands.ts';
import { helpMessage, renderPost, textMessage, postText } from './discord/render.ts';
import { hasManageGuild } from './discord/security.ts';
import { highestRole, isManageableTierRole } from './discord/roles.ts';
import { normalizeText } from './domain/keywords.ts';
import { weekKey } from './domain/time.ts';
import { levelForXp, SIGMA_TIERS, tierForLevel, xpThreshold } from './domain/xp.ts';
import { rarityForVotes } from './domain/rarity.ts';
import { drawAugmentResult } from './domain/augments.ts';
import { releaseDrawReservation } from './draw-responses.ts';
import { queueImageDraw } from './image-draw.ts';
import { queueQuoteCandidate } from './quotes/index.ts';
import { quoteExclusionReason } from './quotes/eligibility.ts';
import { planQuoteMessages, prepareQuotePart, MediaUnavailableError } from './discord/media.ts';
import { Store, type Bind } from './store.ts';
import type { Env, PostRow } from './types.ts';

interface InteractionOption { name: string; value?: string | number | boolean; options?: InteractionOption[] }
export interface SigmaInteraction {
  id?: string;
  channel_id?: string;
  guild_id?: string;
  member?: { user?: { id: string; bot?: boolean }; permissions?: string };
  data?: {
    name?: string;
    options?: InteractionOption[];
    resolved?: { channels?: Record<string, { id?: string; type?: number; guild_id?: string }> };
  };
}

class InputError extends Error {}
const snowflakePattern = /^[1-9]\d{0,19}$/;
function snowflake(value: unknown): string {
  if (typeof value !== 'string' || !snowflakePattern.test(value) || BigInt(value) > 18_446_744_073_709_551_615n) {
    throw new InputError('請從選單選成員、頻道或身分組。');
  }
  return value;
}
async function postId(value: unknown, store: Store, guildId: string, requireMessageLink = false): Promise<string> {
  if (typeof value !== 'string' || !value.trim() || value.length>500) throw new InputError(requireMessageLink
    ? '貼本伺服器的圖片訊息連結給我，最多 500 字。' : '貼一段內容或 Discord 訊息連結給我，最多 500 字。');
  const reference=value.trim();
  const link=reference.match(/^https:\/\/(?:(?:canary|ptb)\.)?discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)\/?$/);
  if(link) {
    if(link[1]!==guildId) throw new InputError('這不是本伺服器的訊息，請換一個連結。');
    const row=await store.one<{id:string}>(`WITH allowed_posts AS (
        SELECT p.id FROM posts p LEFT JOIN quote_sources q ON q.post_id=p.id WHERE q.guild_id IS NULL OR q.guild_id=?
      ) SELECT m.post_id AS id FROM post_messages m JOIN allowed_posts p ON p.id=m.post_id WHERE m.message_id=? AND m.channel_id=?
      UNION SELECT json_extract(o.payload,'$.postId') AS id FROM outbox o JOIN allowed_posts p ON p.id=json_extract(o.payload,'$.postId')
        WHERE o.message_id=? AND o.channel_id=?
      UNION SELECT q.post_id AS id FROM quote_sources q JOIN allowed_posts p ON p.id=q.post_id WHERE q.message_id=? AND q.channel_id=?
      LIMIT 1`,[guildId,link[3],link[2],link[3],link[2],link[3],link[2]]);
    if(row) return row.id;
    throw new InputError('這則找不到對應的貼文。請複製我發的那則訊息連結。');
  }
  if(requireMessageLink) throw new InputError('貼本伺服器的圖片訊息連結給我。');
  const exact=await store.one<{id:string}>('SELECT id FROM posts WHERE id=? OR url=? LIMIT 1',[reference,reference]);
  if(exact) return exact.id;
  if(reference.length<2) throw new InputError('至少貼兩個字，才能找貼文。');
  const rows=await store.all<{id:string}>('SELECT id FROM posts WHERE instr(text,?)>0 LIMIT 2',[reference]);
  if(rows.length>1) throw new InputError('有多篇符合。多貼幾個字，或直接給 Discord 訊息連結。');
  if(!rows.length) throw new InputError('找不到這篇。換段內容，或貼 Discord 訊息連結給我。');
  return rows[0].id;
}

/** Withdraw the whole saved quote, fencing pending sends without deleting its
 * snapshots, public Discord messages, XP receipts or role work. */
async function withdrawPost(store: Store, id: string, now: number): Promise<void> {
  await store.batch([
    ['UPDATE featured SET active=0,bubble_enabled=0 WHERE post_id=? AND (active<>0 OR bubble_enabled<>0)', [id]],
    ["UPDATE posts SET status='excluded' WHERE id=? AND status<>'excluded'", [id]],
    ["UPDATE draw_responses SET status='cancelled' WHERE post_id=? AND status='pending'", [id]],
    ["UPDATE vote_tasks SET done=1,votes=0,updated_at=? WHERE post_id=? AND (done<>1 OR votes IS NULL OR votes<>0) AND run_id IN (SELECT id FROM vote_runs WHERE status='pending')", [now, id]],
    ["UPDATE outbox SET status='cancelled',revision=revision+1 WHERE status IN ('pending','uncertain','sending') AND kind<>'roles' AND (json_extract(payload,'$.postId')=? OR id=?)", [id, `manual:${id}`]],
  ]);
}
function optionValues(interaction: SigmaInteraction): Record<string, unknown> {
  return Object.fromEntries((interaction.data?.options?.[0]?.options ?? []).map(option => [option.name, option.value]));
}
function dateLabel(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '尚未同步';
  return new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', dateStyle: 'short', timeStyle: 'short', hour12: false }).format(ms);
}
function postMessage(post: PostRow, title: string): MessagePayload {
  return { postId: post.id, ...renderPost({
    id: post.id, author: post.author, text: post.text, url: post.url,
    imageUrl: post.image_url, publishedAt: post.published_at,
    selectedWeek: post.selected_week, votes: post.votes,
  }, { title }) };
}
function excerpt(text: string, limit = 110): string {
  const result = postText(text).replace(/\s+/g, ' ').replace(/[\\`*_~|<>\[\]]/g, '');
  return result.length > limit ? `${result.slice(0, limit)}…` : result || '圖片金句';
}
const featuredSelect = `SELECT p.*,f.votes,f.selected_at,f.week AS selected_week FROM featured f JOIN posts p ON p.id=f.post_id WHERE f.active=1 AND p.status<>'excluded'`;

/** Every collected quote stays drawable after leaving the hall. */
export const DRAW_POOL_SELECT = `SELECT p.*,f.votes,f.selected_at,f.week AS selected_week
  FROM posts p JOIN quote_sources q ON q.post_id=p.id
  LEFT JOIN featured f ON f.post_id=p.id AND f.active=1
  WHERE p.status<>'excluded' AND q.media_missing=0`;

function queueAllRoles(now: number): [string, Bind[]] {
  return [`INSERT INTO outbox(id,kind,payload,created_at,next_at)
    SELECT 'roles:'||user_id,'roles',json_object('userId',user_id),?,? FROM members WHERE xp>0
    ON CONFLICT(id) DO UPDATE SET status='pending',next_at=excluded.next_at,error=NULL,attempts=0,revision=outbox.revision+1`, [now, now]];
}

async function roleContext(env: Env, discord: DiscordClient): Promise<{ roles: DiscordRole[]; highest: DiscordRole }> {
  const me = await discord.getMe();
  const member = await discord.getMember(env.DISCORD_GUILD_ID, me.id);
  const roles = await discord.getRoles(env.DISCORD_GUILD_ID);
  const mine = roles.filter(role => role.id === env.DISCORD_GUILD_ID || member.roles.includes(role.id));
  const permissions = mine.reduce((all, role) => all | BigInt(role.permissions), 0n);
  if (!(permissions & ((1n << 28n) | (1n << 3n)))) throw new InputError('我缺少「管理身分組」權限，請先開啟。');
  const highest = highestRole(mine, env.DISCORD_GUILD_ID);
  if (!highest || highest.id === env.DISCORD_GUILD_ID) throw new InputError('把我的身分組拉到段位上方，再設定一次。');
  return { roles, highest };
}

async function configureRoles(action: string, values: Record<string, unknown>, env: Env, store: Store, discord: DiscordClient, now: number): Promise<MessagePayload> {
  const owner = await store.lock('roles-setup', now, 120_000);
  if (!owner) return textMessage('段位還在設定，稍等一下。', true);
  try {
    const context = await roleContext(env, discord);
    const mappings = await store.all<{ tier: number; role_id: string }>('SELECT * FROM tier_roles');
    if (action === 'role_bind') {
      const tier = Number(values['段位']);
      if (!Number.isInteger(tier) || tier < 1 || tier > 6) throw new InputError('段位和身分組都要選。');
      const id = snowflake(values['身分組']);
      const target = context.roles.find(role => role.id === id);
      if (!isManageableTierRole(target, context.highest, env.DISCORD_GUILD_ID)) {
        throw new InputError('這個角色不能用。要沒有額外權限、不是整合角色，而且放在我的身分組下方。');
      }
      if (mappings.some(mapping => mapping.role_id === id && mapping.tier !== tier - 1)) throw new InputError('這個身分組已經給別的段位用了，換一個。');
      const settings = await store.settings();
      let retired: string[] = [];
      try { retired = JSON.parse(settings.retired_tier_roles ?? '[]') as string[]; } catch { /* Empty when not initialized. */ }
      const previous = mappings.find(mapping => mapping.tier === tier - 1)?.role_id;
      if (previous && previous !== id) retired.push(previous);
      retired = [...new Set(retired)].filter(role => role !== id);
      await store.batch([
        ['INSERT INTO tier_roles(tier,role_id) VALUES (?,?) ON CONFLICT(tier) DO UPDATE SET role_id=excluded.role_id', [tier - 1, id]],
        ["INSERT INTO settings VALUES ('retired_tier_roles',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify(retired)]],
        queueAllRoles(now),
      ]);
      return textMessage(`「${SIGMA_TIERS[tier - 1]!.title}」綁到 <@&${id}> 了。`, true);
    }
    let created = 0;
    for (const tier of SIGMA_TIERS) {
      const mapping = mappings.find(item => item.tier === tier.index);
      if (mapping && context.roles.some(role => role.id === mapping.role_id)) {
        if (!isManageableTierRole(context.roles.find(role => role.id === mapping.role_id), context.highest, env.DISCORD_GUILD_ID)) {
          throw new InputError(`「${tier.title}」的位置不對。請移到機器人角色下方並移除額外權限。`);
        }
        continue;
      }
      // Recover a role created before an interrupted D1 write, avoiding blind duplicates.
      const existing = context.roles.filter(role => role.name === tier.title && isManageableTierRole(role, context.highest, env.DISCORD_GUILD_ID) && !mappings.some(item => item.role_id === role.id));
      if (existing.length > 1) throw new InputError(`「${tier.title}」有好幾個同名角色。用「綁定段位身分組」告訴我要哪個。`);
      const role = existing[0] ?? await discord.createRole(env.DISCORD_GUILD_ID, tier.title);
      await store.run('INSERT INTO tier_roles(tier,role_id) VALUES (?,?) ON CONFLICT(tier) DO UPDATE SET role_id=excluded.role_id', [tier.index, role.id]);
      mappings.push({ tier: tier.index, role_id: role.id });
      created += existing.length ? 0 : 1;
    }
    await store.batch([queueAllRoles(now)]);
    return textMessage(`六個西格馬段位身分組好了（新建 ${created} 個）。名字看起來滿厲害的。`, true);
  } finally {
    await store.unlock('roles-setup', owner);
  }
}

async function configure(values: Record<string, unknown>, interaction: SigmaInteraction, env: Env, store: Store, discord: DiscordClient, now: number): Promise<MessagePayload> {
  const action = String(values['動作'] ?? '');
  if (action === 'roles_create' || action === 'role_bind') return configureRoles(action, values, env, store, discord, now);
  if (action === 'ambient_on' || action === 'ambient_off') {
    const enabled=action==='ambient_on';
    await store.batch([
      ["UPDATE ambient_state SET count=0,next_threshold=5+abs(random()%11),enabled_at=? WHERE id=1 AND ?=1 AND NOT EXISTS(SELECT 1 FROM settings WHERE key='ambient_enabled' AND value='true')",[now,Number(enabled)]],
      ["INSERT INTO settings VALUES('ambient_enabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[String(enabled)]],
      ["UPDATE outbox SET status='cancelled',revision=revision+1 WHERE kind='ambient' AND status='pending' AND ?=0",[Number(enabled)]],
    ]);
    return textMessage(enabled?'好，偶爾出來講兩句。':'好，我先安靜。',true);
  }
  if (action === 'source_on' || action === 'source_off') {
    await store.batch([
      ["INSERT INTO settings SELECT 'quote_cutover_at',? WHERE ?='true' ON CONFLICT(key) DO NOTHING",[String(now),String(action==='source_on')]],
      ["INSERT INTO settings VALUES('quote_enabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[String(action==='source_on')]],
    ]);
    return textMessage(action === 'source_on' ? '金句蒐集開了。我看看你們又講了什麼。' : '金句蒐集關了，先讓你們喘一下。', true);
  }
  if (action === 'archaeology_on' || action === 'archaeology_off') {
    await store.set('archaeology_enabled', String(action === 'archaeology_on'));
    return textMessage(action === 'archaeology_on' ? '每日考古已開啟，20:00 貼一篇舊文。' : '每日考古已關閉。', true);
  }
  const channelActions = ['post_channel', 'featured_channel', 'admin_channel', 'chat_enable', 'chat_disable'];
  if (!channelActions.includes(action)) throw new InputError('先從選單選一個「動作」。');
  const channel = snowflake(values['頻道']);
  const resolved = interaction.data?.resolved?.channels?.[channel];
  if (!resolved || ![0, 5].includes(resolved.type ?? -1) || (resolved.guild_id && resolved.guild_id !== env.DISCORD_GUILD_ID)) {
    throw new InputError('從選單選這個伺服器的一般文字或公告頻道。');
  }
  if (action === 'chat_enable') {
    // Reserve room for quote scans, voting and delivery within Workers' 32 invocation limit.
    // The predicate and write are one statement so concurrent commands cannot exceed 24.
    const result = await store.run(`INSERT INTO chat_channels(channel_id,enabled,cursor)
      SELECT ?,1,NULL WHERE (SELECT COUNT(*) FROM chat_channels WHERE enabled=1)<24
        OR EXISTS(SELECT 1 FROM chat_channels WHERE channel_id=? AND enabled=1)
      ON CONFLICT(channel_id) DO UPDATE SET enabled=1,cursor=CASE WHEN chat_channels.enabled=0 THEN NULL ELSE chat_channels.cursor END,last_error=NULL`, [channel, channel]);
    if (!result.meta.changes) throw new InputError('最多啟用 24 個聊天頻道，先停用一個再加。');
    return textMessage(`<#${channel}> 已啟用。我會看這邊。`, true);
  }
  if (action === 'chat_disable') {
    await store.run('UPDATE chat_channels SET enabled=0 WHERE channel_id=?', [channel]);
    return textMessage(`<#${channel}> 已停用。`, true);
  }
  await store.set(action, channel);
  return textMessage(`${({ post_channel: '考古', featured_channel: '殿堂', admin_channel: '管理' } as Record<string, string>)[action]}頻道改到 <#${channel}> 了。`, true);
}

async function manageKeywords(values: Record<string, unknown>, store: Store, guildId: string): Promise<MessagePayload> {
  const action = String(values['動作'] ?? '');
  if (action === 'list' && (values['貼文'] === undefined || values['貼文'] === '')) {
    const page = Number(values['頁數'] ?? 1);
    if (!Number.isInteger(page) || page < 1 || page > 100_000) throw new InputError('頁數必須是 1 到 100000 的整數。');
    // A word stays enabled if any active post can trigger it. List each word once.
    const selection = `SELECT k.word,MAX(CASE WHEN k.blocked=0 AND f.bubble_enabled=1 THEN 1 ELSE 0 END) AS enabled
      FROM keywords k JOIN featured f ON f.post_id=k.post_id JOIN posts p ON p.id=k.post_id
      WHERE f.active=1 AND p.status<>'excluded' GROUP BY k.word`;
    const count = await store.one<{total:number}>(`SELECT COUNT(*) AS total FROM (${selection})`);
    const pages = Math.max(1, Math.ceil((count?.total ?? 0) / 20));
    if (page > pages) return textMessage(`目前只有 ${pages} 頁，後面沒了。`, true);
    const words = await store.all<{word:string;enabled:number}>(`${selection} ORDER BY enabled DESC,word LIMIT 20 OFFSET ?`, [(page - 1) * 20]);
    return textMessage(`西格馬關鍵字｜第 ${page}/${pages} 頁\n${words.length ? words.map(word => `${word.enabled ? '' : '🚫 '}${word.word}`).join('、') : '還沒設關鍵字。'}${words.some(word => !word.enabled) ? '\n🚫 已停用' : ''}${page < pages ? `\n下一頁：/sig 關鍵字 動作:查看關鍵字 頁數:${page + 1}` : ''}`, true);
  }
  const id = await postId(values['貼文'],store,guildId);
  const selected = await store.one<{ bubble_enabled: number }>('SELECT bubble_enabled FROM featured WHERE post_id=? AND active=1', [id]);
  if (!selected) throw new InputError('這篇尚未入選，或已撤選。可以用 /sig 殿堂 查看精選。');
  if (action === 'list') {
    const words = await store.all<{ word: string; origin: string; blocked: number }>('SELECT word,origin,blocked FROM keywords WHERE post_id=? ORDER BY blocked,origin,word', [id]);
    return textMessage(`西格馬關鍵字｜${selected.bubble_enabled ? '冒泡已啟用' : '冒泡已停用'}\n${words.length ? words.map(word => `${word.blocked ? '🚫' : '·'} ${word.word}（${word.origin === 'manual' ? '人工' : '自動'}）`).join('\n') : '還沒設關鍵字。'}`, true);
  }
  if (action === 'disable' || action === 'enable') {
    await store.run('UPDATE featured SET bubble_enabled=? WHERE post_id=?', [Number(action === 'enable'), id]);
    return textMessage(action === 'enable' ? '這篇已啟用冒泡。' : '這篇已停用冒泡。', true);
  }
  if (action !== 'add' && action !== 'remove') throw new InputError('關鍵字要怎麼改？先從選單選動作。');
  const word = typeof values['詞'] === 'string' ? normalizeText(values['詞']) : '';
  const han = (word.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (word.match(/\p{Script=Latin}/gu) ?? []).length;
  if ([...word].length > 40 || !/^[\p{Script=Han}\p{Script=Latin}\p{Number}\s]+$/u.test(word) || !(han >= 2 || (han === 0 && latin >= 3))) {
    throw new InputError('關鍵字最多 40 字，中文至少兩字、英文至少三個字母。網址、提及和符號先拿掉。');
  }
  await store.run(`INSERT INTO keywords(post_id,word,origin,blocked) VALUES (?,?,'manual',?)
    ON CONFLICT(post_id,word) DO UPDATE SET origin='manual',blocked=excluded.blocked`, [id, word, Number(action === 'remove')]);
  return textMessage(action === 'add' ? `「${word}」加進去了。` : `「${word}」已停用。`, true);
}

/** Runs after signature verification and the initial deferred response. */
export async function handleInteraction(interaction: SigmaInteraction, env: Env, store: Store, discord: DiscordClient, now: number): Promise<MessagePayload> {
  try {
    if (interaction.guild_id !== env.DISCORD_GUILD_ID || !interaction.member?.user) return textMessage('這裡不能用，要在設定的伺服器執行。', true);
    if (interaction.data?.name !== 'sig') return textMessage('用 /sig 叫我就好。', true);
    const command = interaction.data.options?.[0]?.name ?? '';
    if (ADMIN_SUBCOMMANDS.has(command) && !hasManageGuild(interaction.member.permissions)) return textMessage('這個指令需要「管理伺服器」權限。', true);
    const values = optionValues(interaction);
    const maintenance = await store.one<{value:string}>("SELECT value FROM settings WHERE key='maintenance_mode'");
    if(maintenance?.value==='true') return textMessage('我整理一下，等一下再叫我。',true);
    if (command === '說明') return helpMessage();
    if (command === '抽增幅') return textMessage(drawAugmentResult());
    if (command === '設定') return await configure(values, interaction, env, store, discord, now);
    if (command === '關鍵字') return await manageKeywords(values, store, env.DISCORD_GUILD_ID);
    if (command === '抽圖') return await queueImageDraw(store,discord,env.DISCORD_GUILD_ID,
      snowflake(interaction.id),snowflake(interaction.channel_id),values['時間'],now,values['成員']);
    if (command === '抽籤') {
      const previous = interaction.id ? await store.one<{ value: string }>(
        'SELECT post_id AS value FROM draw_responses WHERE interaction_id=?', [interaction.id],
      ) : null;
      const channel = interaction.id ? snowflake(interaction.channel_id) : null;
      // Selection and the per-post cycle receipt share one write transaction.
      // Interaction intents trigger the cycle write, so replaying the same
      // interaction never consumes another draw even if its delivery was unclear.
      const selection = `WITH candidates AS (${DRAW_POOL_SELECT}), current_cycle AS (
        SELECT COALESCE(MAX(cycle),1) AS cycle FROM draw_history
      ), next_cycle AS (
        SELECT cycle + NOT EXISTS (
          SELECT 1 FROM candidates p LEFT JOIN draw_history h ON h.post_id=p.id
          WHERE COALESCE(h.cycle,0)<current_cycle.cycle
        ) AS cycle FROM current_cycle
      ), chosen AS (
        SELECT p.id,n.cycle FROM candidates p CROSS JOIN next_cycle n
          LEFT JOIN draw_history h ON h.post_id=p.id
        WHERE COALESCE(h.cycle,0)<n.cycle
        ORDER BY (p.id=COALESCE((SELECT value FROM settings WHERE key='draw_last_post_id'),'')),RANDOM()
        LIMIT 1
      )`;
      const selected = previous ?? (interaction.id
        ? await store.one<{ value: string }>(`${selection}
          INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at,cycle)
          SELECT ?,id,?,?,cycle FROM chosen WHERE 1
          ON CONFLICT(interaction_id) DO NOTHING RETURNING post_id AS value`,
          [interaction.id, channel, now])
          ?? await store.one<{ value: string }>('SELECT post_id AS value FROM draw_responses WHERE interaction_id=?', [interaction.id])
        : await store.one<{ value: string }>(`${selection}
          INSERT INTO draw_history(post_id,cycle,drawn_at) SELECT id,cycle,? FROM chosen WHERE 1
          ON CONFLICT(post_id) DO UPDATE SET cycle=excluded.cycle,drawn_at=excluded.drawn_at,receipt_id=NULL
          RETURNING post_id AS value`, [now]));
      const post = selected ? await store.one<PostRow>(`SELECT * FROM (${DRAW_POOL_SELECT}) WHERE id=?`, [selected.value]) : null;
      if (!post) return textMessage('等等，還沒東西能抽。先看看你們有沒有金句。');
      try {
        const descriptors = await planQuoteMessages(store, discord, post);
        for (let index=0;index<descriptors.length;index++) {
          try {
            const message=await prepareQuotePart(store,discord,post,descriptors[index]!);
            message.quoteParts=descriptors.slice(index);
            return message;
          } catch(error) {if(!(error instanceof MediaUnavailableError)) throw error;}
        }
        throw new MediaUnavailableError();
      } catch(error) {
        if(!(error instanceof MediaUnavailableError)) {
          if(interaction.id) await store.enqueue(`draw-retry:${interaction.id}`,'draw_retry',channel,
            {postId:post.id,parentInteractionId:interaction.id},now+60_000);
          throw error;
        }
        if(interaction.id) await releaseDrawReservation(store,interaction.id,post.id,now);
        // An unavailable image is silent and can be retried on a later draw.
        // The caller removes only the loading placeholder after logging this.
        throw error;
      }
    }
    if (command === '殿堂') {
      const page = Number(values['頁數'] ?? 1);
      if (!Number.isInteger(page) || page < 1 || page > 100_000) throw new InputError('頁數必須是 1 到 100000 的整數。');
      const count = await store.one<{ total: number }>("SELECT COUNT(*) AS total FROM featured f JOIN posts p ON p.id=f.post_id WHERE f.active=1 AND p.status<>'excluded'");
      const pages = Math.max(1, Math.ceil((count?.total ?? 0) / 5));
      if (page > pages) return textMessage(`目前只有 ${pages} 頁，後面沒了。`);
      const posts = await store.all<PostRow>(`${featuredSelect} ORDER BY f.selected_at DESC,p.id LIMIT 5 OFFSET ?`, [(page - 1) * 5]);
      return textMessage(`西格馬殿堂｜第 ${page}/${pages} 頁\n${posts.length ? '都收在這了。\n' + posts.map((post,index) => `\n${(page-1)*5+index+1}. ${excerpt(post.text)}\n${rarityForVotes(post.votes ?? 0)} · ${post.votes} 票 · ${post.selected_week} 入選`).join('\n') : '這裡先空著。等這週結算。'}`);
    }
    if (command === '封神榜') {
      const week = weekKey(now);
      const posts = await store.all<PostRow & { synced_at: number | null }>(`SELECT p.*,COALESCE(s.votes,0) AS votes,s.synced_at FROM posts p LEFT JOIN scores s ON s.post_id=p.id WHERE p.week=? AND p.status<>'excluded' AND EXISTS(SELECT 1 FROM post_messages m WHERE m.post_id=p.id) ORDER BY votes DESC,p.delivered_at,p.id LIMIT 3`, [week]);
      return textMessage(`西格馬封神榜｜${week} 這一週\n${posts.length ? '這週是這幾句。\n' + posts.map((post, index) => `\n${index + 1}. ${excerpt(post.text, 90)}｜${rarityForVotes(post.votes ?? 0)} · ${post.votes} 票\n同步：${dateLabel(post.synced_at)}`).join('\n') : '本週還沒收錄。'}`);
    }
    if (command === '段位') {
      const member = snowflake(values['成員'] ?? interaction.member.user.id);
      const row = await store.one<{ xp: number }>('SELECT xp FROM members WHERE user_id=?', [member]);
      const xp = row?.xp ?? 0;
      const level = levelForXp(xp);
      const tier = tierForLevel(level);
      return textMessage(`**<@${member}>｜${tier.title}**\nLv${level} · 累積 ${xp} XP\n下一級：${xp}/${xpThreshold(level + 1)} XP，還差 ${xpThreshold(level + 1) - xp} XP。`);
    }
    if (command === '群雄榜') {
      const members = await store.all<{ user_id: string; xp: number }>('SELECT user_id,xp FROM members WHERE xp>0 ORDER BY xp DESC,user_id LIMIT 10');
      return textMessage(`**西格馬群雄榜**\n${members.length ? '我就看看，沒有很在意排名。\n' + members.map((member, index) => `${index + 1}. <@${member.user_id}> · ${tierForLevel(levelForXp(member.xp)).title} · Lv${levelForXp(member.xp)} · ${member.xp} XP`).join('\n') : '還沒有人上榜。'}`);
    }
    if (command === '補文') {
      const link=String(values['連結']??'').trim().match(/^https:\/\/(?:(?:canary|ptb)\.)?discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)\/?$/);
      if(!link || link[1]!==env.DISCORD_GUILD_ID) throw new InputError('貼本伺服器的原訊息連結給我。');
      const enabled=await store.one('SELECT channel_id FROM chat_channels WHERE channel_id=? AND enabled=1',[link[2]!]);
      if(!enabled) throw new InputError('這個頻道還沒啟用，用 /sig 設定 開一下。');
      const existing=await store.post(`discord:${link[3]}`);
      if(existing?.status==='excluded') throw new InputError('這則撤下了，不會再收。');
      if(existing) return textMessage('這句已經收了。',true);
      const message=await discord.getMessage(link[2]!,link[3]!);
      if(message.id!==link[3] || message.channel_id!==link[2]) throw new Error('Discord returned mismatched manual quote');
      const excluded=quoteExclusionReason(message);
      if(excluded==='mentions') throw new InputError('這則有標記別人，我不收。');
      if(excluded==='activity') throw new InputError('揪活動的訊息先不收。');
      if(!await queueQuoteCandidate(store,message,now,true)) throw new InputError('這則收不了。要是成員發的文字或上傳圖片。');
      return textMessage('放進待確認了，真人表情滿兩個才收。',true);
    }
    if (command === '撤選' || command === '撤圖') {
      const removeImage = command === '撤圖';
      const id = await postId(values[removeImage ? '連結' : '貼文'],store,env.DISCORD_GUILD_ID,removeImage);
      const post = await store.post(id);
      if (!post) throw new InputError('找不到這篇，換段內容給我。');
      if (removeImage && !await store.one('SELECT post_id FROM quote_media WHERE post_id=? LIMIT 1', [id])) {
        throw new InputError('這則只有文字，沒有圖片可以撤。');
      }
      await withdrawPost(store,id,now);
      return textMessage(removeImage ? '這則撤下了，不會再抽。' : '已撤選。', true);
    }
    if (command === '狀態') {
      const settings=await store.settings();
      const scan=await store.all<{channel_id:string;round:number;last_complete_at:number|null;round_started_at:number|null;last_error:string|null;retry_at:number;before_id:string|null;cutoff_at:number|null}>(`SELECT c.channel_id,COALESCE(q.round,0) AS round,q.last_complete_at,q.round_started_at,q.last_error,COALESCE(q.retry_at,0) AS retry_at,q.before_id,q.cutoff_at FROM chat_channels c LEFT JOIN quote_scan_channels q ON q.channel_id=c.channel_id WHERE c.enabled=1 ORDER BY c.channel_id`);
      const backlog=await store.one<{waiting:number;ready:number;errors:number}>('SELECT COUNT(*) AS waiting,COALESCE(SUM(raw_count>=2),0) AS ready,COALESCE(SUM(last_error IS NOT NULL),0) AS errors FROM quote_candidates');
      // Read one consistent snapshot. Copies admitted during a round first participate in the next one.
      const votes=await store.one<{tracked:number;remaining:number;retrying:number;started_at:number|null;previous_ms:number|null}>(`WITH current_round AS (
        SELECT created_at FROM vote_runs WHERE kind='live' AND status='pending' AND id GLOB 'live:v3:*'
        ORDER BY created_at DESC LIMIT 1
      ) SELECT COUNT(*) AS tracked,COUNT(*) FILTER (WHERE m.enrolled_after<r.created_at AND m.completed_cycle<r.created_at) AS remaining,
        COUNT(*) FILTER (WHERE m.last_error IS NOT NULL) AS retrying,
        (SELECT created_at FROM current_round) AS started_at,
        (SELECT completed_at-created_at FROM vote_runs WHERE kind='live' AND status='complete' AND completed_at IS NOT NULL
          ORDER BY created_at DESC LIMIT 1) AS previous_ms
        FROM live_vote_messages m LEFT JOIN current_round r ON 1`);
      const library=await store.one<{total:number;hall:number;unavailable:number}>(`SELECT COUNT(*) AS total,COALESCE(SUM(EXISTS(SELECT 1 FROM featured f WHERE f.post_id=p.id AND f.active=1)),0) AS hall,COALESCE(SUM(q.media_missing),0) AS unavailable FROM quote_sources q JOIN posts p ON p.id=q.post_id WHERE p.status<>'excluded'`);
      const jobs=await store.one<{total:number}>("SELECT COUNT(*) AS total FROM outbox WHERE kind<>'notice' AND status IN ('pending','uncertain','sending')");
      const diagnostic=await store.one<{created_at:number;message:string}>("SELECT created_at,json_extract(payload,'$.message') AS message FROM outbox WHERE kind='notice' ORDER BY created_at DESC,id DESC LIMIT 1");
      return textMessage([
        `${BOT_DISPLAY_NAME}｜值班紀錄`,
        `金句蒐集：${settings.quote_enabled==='true'?'開啟':'關閉'} · 回掃最近 90 天`,
        `收藏 ${library?.total??0} 則 · 殿堂 ${library?.hall??0}/20 則 · 圖片暫時無法顯示 ${library?.unavailable??0} 則`,
        `收錄候選 ${backlog?.waiting??0} 則 · 待驗票 ${backlog?.ready??0} 則 · 候選重試 ${backlog?.errors??0} 則`,
        `計票追蹤 ${votes?.tracked??0} 則原文與副本 · ${votes?.started_at==null?'等待下一輪':`本輪還有 ${votes.remaining} 則未查完`} · 重試 ${votes?.retrying??0} 則`,
        votes?.previous_ms==null?'還沒有已完成的計票輪次。':`上輪計票耗時${votes.previous_ms<60_000?'不到 1 分鐘':`約 ${Math.round(votes.previous_ms/60_000)} 分鐘`}。`,
        '每分鐘最多回掃 300 則、確認兩頁反應。晚加的表情會在下一輪回掃時發現。',
        `發送／角色待辦 ${jobs?.total??0} · 每日考古 ${settings.archaeology_enabled==='true'?'開啟':'關閉'}`,
        `隨機插話：${settings.ambient_enabled==='true'?'開啟，每 5～15 則真人訊息出現一次':'關閉'}`,
        ...scan.map(c=>`<#${c.channel_id}> 第 ${c.round+1} 輪${c.round_started_at?`（${dateLabel(c.round_started_at)} 開始）`:'待開始'} · 上輪完成 ${dateLabel(c.last_complete_at)}${c.last_error?' · 重試中':''}${c.retry_at>now?` · ${dateLabel(c.retry_at)}`:''}`),
        ...(diagnostic?[`後台最近紀錄（${dateLabel(diagnostic.created_at)}）：${diagnostic.message.slice(0,250)}`]:[]),
      ].join('\n'),true);
    }
    return textMessage('這個我還不會。用 /sig 說明 看目前有哪些指令。', true);
  } catch (error) {
    if (error instanceof InputError) return textMessage(error.message, true);
    throw error;
  }
}
