import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/** Execute the actual scheduled handler in workerd, with a local TASKS RPC stub
 * and real D1. No Browser binding, network account or production data is used.
 */
test('24 enabled channels plus quote scanning fit the 32 invocation ceiling, including hourly maintenance', async t => {
 const bundle = await build({ stdin: {
  contents: `import worker from './src/index.ts';
   export default { async fetch(request, env) {
    const calls=[]; const pending=[];
    const minute=Number(new URL(request.url).searchParams.get('minute'));
    const original=Date.prototype.getUTCMinutes;
    Date.prototype.getUTCMinutes=()=>minute;
    try {
     await worker.scheduled({}, {...env,TASKS:{async run(kind,channelId){calls.push({kind,...(channelId?{channelId}:{})});}}},
      {waitUntil(promise){pending.push(promise);}});
     await Promise.all(pending);
     return Response.json({calls,browserBinding:!!env.BROWSER});
    } finally {Date.prototype.getUTCMinutes=original;}
   }};`,
  resolveDir: fileURLToPath(new URL('../', import.meta.url)), sourcefile: 'quote-scheduler-runtime.ts', loader: 'ts',
 }, bundle: true, platform: 'browser', format: 'esm', target: 'es2023', write: false, external: ['cloudflare:workers'] });
 const worker = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-09-21', cf: false,
  d1Databases: ['DB'], bindings: { DISCORD_BOT_TOKEN: 'synthetic-token', DISCORD_GUILD_ID: '20' },
  outboundService: async () => { throw new Error('scheduler should not directly call external services'); },
 }));
 t.after(() => worker.dispose());
 const db = await worker.getD1Database('DB');
 await db.exec('CREATE TABLE chat_channels(channel_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL,last_polled_at INTEGER)');
 await db.batch(Array.from({ length: 26 }, (_, i) => db.prepare('INSERT INTO chat_channels VALUES(?,?,?)').bind(String(i + 100), i < 25 ? 1 : 0, i)));
 for (const minute of [17, 0]) {
  const response = await worker.dispatchFetch(`https://local.test/?minute=${minute}`);
  assert.equal(response.status, 200);
  const result = await response.json() as { calls: Array<{kind: string; channelId?: string}>; browserBinding: boolean };
  assert.equal(result.browserBinding, false);
  const chat = result.calls.filter(call => call.kind === 'chat');
  assert.equal(chat.length, 24); assert.deepEqual(chat.map(call => call.channelId).sort(), Array.from({ length: 24 }, (_, i) => String(i + 100)));
  assert.equal(result.calls.filter(call => call.kind === 'quote_scan').length, 1);
  assert.equal(result.calls.filter(call => call.kind === 'quote_collect').length, 1);
  assert.equal(result.calls.filter(call => call.kind === 'maintenance').length, minute === 0 ? 1 : 0);
  assert.deepEqual(result.calls.slice(-2).map(call => call.kind), ['curate', 'outbox']);
  assert.ok(!result.calls.some(call => call.kind === 'source' || call.kind === 'ghost'));
  assert.equal(result.calls.length, minute === 0 ? 30 : 29);
  assert.ok(result.calls.length + 1 <= 32, 'RPC calls plus the D1 discovery request exceed free invocation limit');
 }
});
