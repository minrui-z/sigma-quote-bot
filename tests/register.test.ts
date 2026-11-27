import assert from 'node:assert/strict';
import test from 'node:test';
import { registerCommands } from '../scripts/register-commands.ts';

test('register upserts just the guild /sig command and preserves the chosen bot name', async t => {
  const env = { DISCORD_APPLICATION_ID: '10', DISCORD_GUILD_ID: '20', DISCORD_BOT_TOKEN: 'test-token' };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://discord.com');
    const command = JSON.parse(String(init.body));
    assert.equal(command.name, 'sig');
    assert.ok(command.options.some((o: {name: string}) => o.name === '抽籤'));
    calls.push(init.method + ' ' + url.pathname);
    return Response.json({ id: '30' });
  });
  await registerCommands([]);
  assert.deepEqual(calls, ['POST /api/v10/applications/10/guilds/20/commands']);
});
