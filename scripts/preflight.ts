import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiscordClient } from '../src/discord/client.ts';

const REQUIRED = ['DISCORD_APPLICATION_ID', 'DISCORD_PUBLIC_KEY', 'DISCORD_BOT_TOKEN', 'DISCORD_GUILD_ID'] as const;
const PERMISSIONS = (1n << 28n) | (1n << 10n) | (1n << 16n) | (1n << 11n) | (1n << 14n) | (1n << 15n) | (1n << 6n);

/** Read-only. Use --remote to also check the authenticated Bot and optional health URL. */
export async function preflight(args: string[] = process.argv.slice(2)): Promise<boolean> {
  if (existsSync('.dev.vars')) process.loadEnvFile('.dev.vars');
  if (args.some(arg => arg !== '--remote')) throw new Error('唯一選用參數為 --remote（執行唯讀連線檢查）。');
  let configured = true;
  for (const name of REQUIRED) {
    const value = process.env[name];
    const valid = !!value && (name.endsWith('_ID') ? /^[1-9]\d{0,19}$/.test(value) : name === 'DISCORD_PUBLIC_KEY' ? /^[a-f\d]{64}$/i.test(value) : true);
    console.log(`${name}: ${valid ? '已設定' : '未設定或格式無效'}`);
    configured &&= valid;
  }
  if (process.env.DISCORD_APPLICATION_ID && /^\d+$/.test(process.env.DISCORD_APPLICATION_ID)) {
    const invite = new URL('https://discord.com/oauth2/authorize');
    invite.searchParams.set('client_id', process.env.DISCORD_APPLICATION_ID);
    invite.searchParams.set('scope', 'bot applications.commands');
    invite.searchParams.set('permissions', PERMISSIONS.toString());
    if (process.env.DISCORD_GUILD_ID && /^\d+$/.test(process.env.DISCORD_GUILD_ID)) {
      invite.searchParams.set('guild_id', process.env.DISCORD_GUILD_ID);
      invite.searchParams.set('disable_guild_select', 'true');
    }
    console.log(`邀請連結（只含公開 ID）：${invite}`);
  }
  console.log('請在 Developer Portal 開啟 Message Content Intent 和 Server Members Intent，並將 Bot 的角色移到六個段位角色上方。');
  console.log('部署後，將 Discord 的 Interactions Endpoint URL 設為你的 Worker 網址加上 /interactions。');
  if (!args.includes('--remote')) {
    console.log('未呼叫外部服務。執行 npm run preflight -- --remote 可進行唯讀連線檢查。');
    return configured;
  }
  if (!configured) {
    console.log('必要設定未完成，已略過遠端檢查。');
    return false;
  }
  try {
    const client = new DiscordClient(process.env.DISCORD_BOT_TOKEN!);
    const me = await client.getMe();
    if (me.id !== process.env.DISCORD_APPLICATION_ID) {
      console.log('這個 Bot Token 對應的機器人與 Application ID 不一致。');
      return false;
    }
    const member = await client.getMember(process.env.DISCORD_GUILD_ID!, me.id);
    const roles = await client.getRoles(process.env.DISCORD_GUILD_ID!);
    const mine = roles.filter(role => role.id === process.env.DISCORD_GUILD_ID || member.roles.includes(role.id));
    const permissions = mine.reduce((value, role) => value | BigInt(role.permissions), 0n);
    const canManage = !!(permissions & ((1n << 28n) | (1n << 3n)));
    console.log('已連上 Discord 並確認機器人身分。');
    console.log(`指定伺服器：已加入；管理身分組：${canManage ? '已具備' : '缺少'}`);
    const urlValue = process.env.SIGMA_HEALTH_URL;
    if (urlValue) {
      const url = new URL(urlValue);
      if (url.protocol !== 'https:' || url.username || url.password || url.search) throw new Error('SIGMA_HEALTH_URL 必須是不含帳密或查詢參數的 HTTPS URL。');
      const result = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      console.log(`Worker 健康檢查：HTTP ${result.status}`);
      if (!result.ok) return false;
    } else console.log('未設定 SIGMA_HEALTH_URL，略過 Worker 健康檢查。');
    return canManage;
  } catch {
    console.log('遠端檢查失敗。請確認 Token、伺服器成員資格、角色權限及健康檢查網址；不輸出密鑰。');
    return false;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  preflight().then(ok => { if (!ok) process.exitCode = 1; }).catch(() => {
    console.error('設定檢查失敗，請確認 .dev.vars 格式及參數。');
    process.exitCode = 1;
  });
}
