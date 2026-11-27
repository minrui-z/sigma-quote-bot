import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response as MockResponse, convertV4MiniflareOptions } from 'miniflare';

/** Executes production HTTP code in workerd. Node's mocked fetch accepts receivers that
 * workerd's native fetch rejects, so the Node-only HTTP tests cannot catch that regression.
 * Every outgoing request is handled locally; no production credentials or APIs are used.
 */
test('workerd completes a signed /sig 說明 through actual D1 and edits the deferred Discord response', async (t) => {
  const now = Date.now();
  const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('hex');
  const { outputFiles } = await build({
    stdin: {
      contents: `import { handleRequest } from './src/http.ts';
        export default { async fetch(request, env, ctx) {
          const pending = [];
          const response = await handleRequest(request, env, {
            waitUntil(promise) { pending.push(promise); ctx.waitUntil(promise); }
          });
          // Drain this invocation deterministically, including its production waitUntil task.
          await Promise.all(pending);
          return response;
        }};`,
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      sourcefile: 'sigma-http-runtime-test.ts',
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2023',
    write: false,
  });
  const edits: Array<{ method: string; pathname: string; authorization: string | null; body: Record<string, unknown> }> = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: outputFiles[0]!.text,
    compatibilityDate: '2026-09-21',
    cf: false,
    d1Databases: ['DB'],
    bindings: {
      DISCORD_APPLICATION_ID: '10',
      DISCORD_GUILD_ID: '20',
      DISCORD_PUBLIC_KEY: publicKey,
      DISCORD_BOT_TOKEN: 'synthetic-local-test-token',
    },
    outboundService: async (request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, 'https://discord.com');
      assert.equal(url.pathname, '/api/v10/webhooks/10/synthetic-interaction-token/messages/@original');
      edits.push({
        method: request.method,
        pathname: url.pathname,
        authorization: request.headers.get('Authorization'),
        body: await request.json() as Record<string, unknown>,
      });
      return MockResponse.json({ id: '900', channel_id: '40', author: { id: '10', bot: true }, content: 'local mock' });
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  await db.exec('CREATE TABLE interaction_receipts (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL)');
  await db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const body = JSON.stringify({
    id: '100', type: 2, application_id: '10', guild_id: '20', token: 'synthetic-interaction-token',
    member: { user: { id: '30' }, permissions: '0' },
    data: { name: 'sig', options: [{ name: '說明', type: 1 }] },
  });
  const timestamp = String(Math.floor(now / 1000));
  const signature = Buffer.from(await crypto.subtle.sign('Ed25519', keys.privateKey,
    new TextEncoder().encode(timestamp + body))).toString('hex');
  const response = await mf.dispatchFetch('https://sigma.local/interactions', {
    method: 'POST', body,
    headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': timestamp },
  });
  assert.equal(response.status, 200);
  const acknowledgement = await response.json() as { type: number; data: { flags: number } };
  assert.equal(acknowledgement.type, 5);
  assert.equal(acknowledgement.data.flags, 64);
  assert.equal(edits.length, 1, 'deferred response must complete through workerd native fetch');
  assert.equal(edits[0]!.method, 'PATCH');
  assert.equal(edits[0]!.authorization, null);
  assert.match(String(edits[0]!.body.content), /陳秉均\(機器人世界線\)/);
  assert.match(String(edits[0]!.body.content), /\/sig 抽籤/);
  assert.deepEqual(edits[0]!.body.allowed_mentions, { parse: [], replied_user: false });
  const receipt = await db.prepare('SELECT * FROM interaction_receipts WHERE id=?').bind('100').first<{ id: string; received_at: number }>();
  assert.equal(receipt?.id, '100');
  assert.ok(receipt && receipt.received_at >= now && receipt.received_at < now + 30_000);
  assert.doesNotMatch(JSON.stringify(receipt), /token/);
});
