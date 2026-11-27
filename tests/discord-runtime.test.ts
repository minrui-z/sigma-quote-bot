import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

/** Execute the real adapter in workerd, not Node's more permissive fetch runtime.
 * All outbound requests are intercepted; no Discord credentials/network are used.
 * https://developers.cloudflare.com/workers/observability/errors/#illegal-invocation-errors
 */
async function runtime(source: string, intercept: (request: Request) => Promise<Response>) {
  const bundle = await build({
    stdin: { contents: source, resolveDir: fileURLToPath(new URL('../', import.meta.url)), sourcefile: 'runtime-test.ts', loader: 'ts' },
    write: false, bundle: true, format: 'esm', platform: 'browser', target: 'es2023',
  });
  const options = convertV4MiniflareOptions({
    modules: true, compatibilityDate: '2026-09-21', script: bundle.outputFiles[0]!.text,
    outboundService: intercept as never,
  });
  return new Miniflare({ ...options, cf: false, telemetry: { enabled: false } });
}

test('Discord adapter calls native Workers fetch with a valid receiver', async () => {
  const calls: string[] = [];
  const worker = await runtime(`
    import { DiscordClient } from './src/discord/client.ts';
    export default { async fetch() {
      try {
        const client = new DiscordClient('test-token');
        const me = await client.getMe();
        const edited = await client.editOriginalInteraction('10','test-interaction',{content:'完成'});
        return Response.json({me:me.id,edited:edited.id});
      } catch(error) {return Response.json({error:error.message},{status:500});}
    }};
  `, async request => {
    const url = new URL(request.url);
    assert.equal(url.hostname, 'discord.com');
    calls.push(`${request.method} ${url.pathname}`);
    return Response.json({ id: request.method === 'GET' ? '10' : '999' });
  });
  try {
    const response = await worker.dispatchFetch('https://local.test/');
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.deepEqual(body, { me: '10', edited: '999' });
    assert.deepEqual(calls, ['GET /api/v10/users/@me', 'PATCH /api/v10/webhooks/10/test-interaction/messages/@original']);
  } finally { await worker.dispose(); }
});

test('editing a deferred ephemeral response omits creation-only flags', async () => {
  let body: Record<string, unknown> | undefined;
  const worker = await runtime(`
    import { DiscordClient } from './src/discord/client.ts';
    import { helpMessage } from './src/discord/render.ts';
    export default { async fetch() {
      try {
        // A closure isolates this payload-contract check from native-fetch receiver bugs.
        const client = new DiscordClient('test-token',{fetcher:(input,init)=>fetch(input,init)});
        await client.editOriginalInteraction('10','test-interaction',helpMessage());
        return Response.json({ok:true});
      } catch(error) {return Response.json({error:error.message},{status:500});}
    }};
  `, async request => {
    body = await request.json() as Record<string, unknown>;
    // Edit Webhook Message only accepts SUPPRESS_EMBEDS and IS_COMPONENTS_V2.
    // https://docs.discord.com/developers/resources/webhook#edit-webhook-message
    if (typeof body.flags === 'number' && (body.flags & ~(4 | 32768))) {
      return Response.json({ code: 50035, message: 'Invalid Form Body' }, { status: 400 });
    }
    return Response.json({ id: '999' });
  });
  try {
    const response = await worker.dispatchFetch('https://local.test/');
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal((Number(body?.flags ?? 0) & 64), 0);
    assert.match(String(body?.content), /陳秉均\(機器人世界線\)/);
  } finally { await worker.dispose(); }
});

test('workerd drops a legacy image URL and sends only plain text', async () => {
  let uploaded=false;
  const worker=await runtime(`
    import {DiscordClient} from './src/discord/client.ts';
    export default {async fetch(){
      const client=new DiscordClient('synthetic-token');
      await client.sendMessage('10',{content:'話少，氣場在。',imageUrl:'https://scontent.cdninstagram.com/photo.jpg'});
      return new Response('ok');
    }};
  `,async request=>{
    assert.equal(new URL(request.url).hostname,'discord.com');
    const payload=await request.json() as Record<string,unknown>;
    assert.equal(payload.content,'話少，氣場在。');
    assert.equal(payload.embeds,undefined);
    assert.equal(payload.imageUrl,undefined);
    assert.equal(payload.attachments,undefined);
    uploaded=true;
    return Response.json({id:'123'});
  });
  try {assert.equal((await worker.dispatchFetch('https://local.test/')).status,200);assert.equal(uploaded,true);}
  finally {await worker.dispose();}
});
