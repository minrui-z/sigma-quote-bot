import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOT_DISPLAY_NAME, SIG_COMMAND } from '../src/discord/commands.ts';

/** Explicit CLI action only. Importing this module never contacts Discord.
 * https://docs.discord.com/developers/interactions/application-commands#create-guild-application-command
 */
export async function registerCommands(args: string[] = process.argv.slice(2)): Promise<void> {
  if (existsSync('.dev.vars')) process.loadEnvFile('.dev.vars');
  const application = process.env.DISCORD_APPLICATION_ID;
  const guild = process.env.DISCORD_GUILD_ID;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!application || !/^\d{1,20}$/.test(application) || !guild || !/^\d{1,20}$/.test(guild) || !token) {
    throw new Error('請在 .dev.vars 或環境變數設定有效的 DISCORD_APPLICATION_ID、DISCORD_GUILD_ID 及 DISCORD_BOT_TOKEN。');
  }
  if (args.some(arg => arg !== '--rename')) throw new Error(`唯一選用參數為 --rename（將 Bot 名稱改成${BOT_DISPLAY_NAME}）。`);
  const send = async (path: string, method: string, body: unknown): Promise<void> => {
    const result = await fetch(`https://discord.com/api/v10${path}`, {
      method, headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    if (!result.ok) {
      // Never print response bodies, request URLs, headers or secret tokens.
      const retry = result.headers.get('Retry-After');
      throw new Error(`Discord 設定失敗（HTTP ${result.status}）${retry && /^\d+(\.\d+)?$/.test(retry) ? `，${retry} 秒後再試` : ''}。`);
    }
    await result.arrayBuffer();
  };
  await send(`/applications/${application}/guilds/${guild}/commands`, 'POST', SIG_COMMAND);
  console.log('已在指定伺服器註冊 /sig 與所有中文子指令。');
  if (args.includes('--rename')) {
    // https://docs.discord.com/developers/resources/user#modify-current-user
    await send('/users/@me', 'PATCH', { username: BOT_DISPLAY_NAME });
    await send(`/guilds/${guild}/members/@me`, 'PATCH', { nick: BOT_DISPLAY_NAME });
    console.log('Bot 名稱與本伺服器暱稱已更新。');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  registerCommands().catch(error => {
    console.error(error instanceof Error && !/fetch|network/i.test(error.message) ? error.message : '網路連線失敗，請稍後重試。');
    process.exitCode = 1;
  });
}
