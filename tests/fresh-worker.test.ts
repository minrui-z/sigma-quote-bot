import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createTestStore } from './helpers/d1.ts';

test('a fresh Worker dispatches scheduled jobs to its own Tasks entrypoint without a configured service', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  const bundled = await build({
    stdin: {
      resolveDir: root,
      contents: `
        import worker from './src/index.ts';
        export {Tasks} from './src/index.ts';
        export default { async fetch(request, env, ctx) {
          const pending = [];
          await worker.scheduled({}, env, { exports: ctx.exports, waitUntil(work) { pending.push(work); } });
          await Promise.all(pending);
          return new Response(null, {status: 204});
        } };
      `,
    },
    bundle: true, platform: 'browser', format: 'esm', target: 'es2023', external: ['cloudflare:workers'], write: false,
  });
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundled.outputFiles[0]!.text, compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags, d1Databases: ['DB'], cf: false,
    bindings: { DISCORD_BOT_TOKEN: 'fixture', DISCORD_GUILD_ID: '10' },
    outboundService: async () => { throw new Error('Fresh installation should not contact Discord without a channel'); },
  }));
  t.after(() => runtime.dispose());

  const fixture = createTestStore();
  t.after(() => fixture.db.close());
  const db = await runtime.getD1Database('DB');
  const schema = await fixture.all<{sql: string}>(`SELECT sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name`);
  await db.batch(schema.map(row => db.prepare(row.sql)));
  await db.prepare(readFileSync(new URL('../scripts/initialize-quotes.sql', import.meta.url), 'utf8')).run();

  const response = await runtime.dispatchFetch('https://local.test/');
  assert.equal(response.status, 204);
  const locks = await db.prepare("SELECT name FROM locks WHERE owner='' ORDER BY name").all<{name: string}>();
  assert.ok(locks.results.some(row => row.name === 'task:quote_scan'));
  assert.ok(locks.results.some(row => row.name === 'task:votes'));
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE kind='notice'").first<{n: number}>())!.n, 0);
});
