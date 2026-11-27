import assert from "node:assert/strict";
import test from "node:test";
import { DiscordClient, DiscordError } from "../src/discord/client";
import { ADMIN_SUBCOMMANDS, SIG_COMMAND } from "../src/discord/commands";
import { helpMessage, renderPost } from "../src/discord/render";
import { hasManageGuild, verifyDiscordSignature } from "../src/discord/security";
import { compareRoleHierarchy, highestRole, isManageableTierRole } from "../src/discord/roles";

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return handler as unknown as typeof fetch;
}

test("role hierarchy resolves tied snowflakes exactly and always keeps everyone lowest", () => {
  const guild = '100';
  const everyone = { id: guild, name: '@everyone', position: 99, permissions: '0', managed: false };
  const older = { id: '900000000000000001', name: 'bot', position: 1, permissions: '0', managed: false };
  const newer = { ...older, id: '900000000000000002', name: 'tier' };
  assert.equal(compareRoleHierarchy(older, newer, guild), 1);
  assert.equal(compareRoleHierarchy(newer, older, guild), -1);
  assert.equal(compareRoleHierarchy(older, older, guild), 0);
  assert.equal(compareRoleHierarchy(everyone, newer, guild), -1);
  assert.equal(compareRoleHierarchy(newer, everyone, guild), 1);
  assert.equal(highestRole([everyone, newer, older], guild)?.id, older.id);
  assert.equal(isManageableTierRole(newer, older, guild), true);
  assert.equal(isManageableTierRole(older, newer, guild), false);
  assert.equal(isManageableTierRole(everyone, older, guild), false);
});

test("signature verification signs the raw UTF-8 body and rejects stale, changed or malformed requests", async () => {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const now = Date.parse("2026-09-21T00:00:00Z");
  const timestamp = String(now / 1000);
  const body = '{ "type": 1, "文字": "西格馬" }';
  const key = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");
  const signature = Buffer.from(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp + body))).toString("hex");
  assert.equal(await verifyDiscordSignature(key, signature, timestamp, body, now), true);
  assert.equal(await verifyDiscordSignature(key, signature, timestamp, JSON.stringify(JSON.parse(body)), now), false);
  assert.equal(await verifyDiscordSignature(key, signature, timestamp, body, now + 300_001), false);
  assert.equal(await verifyDiscordSignature(key, signature, timestamp, body, now - 300_001), false);
  assert.equal(await verifyDiscordSignature(key, "z".repeat(128), timestamp, body, now), false);
  assert.equal(await verifyDiscordSignature(key, null, timestamp, body, now), false);
  assert.equal(await verifyDiscordSignature(key, signature, "NaN", body, now), false);
});

test("reactions paginate by type and encode custom emoji without losing bot flags", async () => {
  let requestUrl = "";
  const client = new DiscordClient("test-secret", { fetcher: mockFetch(async (url) => {
    requestUrl = url;
    return response([{ id: "1", bot: true }, { id: "2", bot: false }]);
  }) });
  const users = await client.getReactionUsers("11", "22", { id: "33", name: "西格馬" }, 1, "99");
  const url = new URL(requestUrl);
  assert.equal(decodeURIComponent(url.pathname), "/api/v10/channels/11/messages/22/reactions/西格馬:33");
  assert.equal(url.searchParams.get("after"), "99");
  assert.equal(url.searchParams.get("type"), "1");
  assert.equal(url.searchParams.get("limit"), "100");
  assert.equal(users[0]!.bot, true);
});

test("message sends suppress all mentions and enforce caller-provided nonce", async () => {
  let sent: Record<string, unknown> = {};
  let authorization = "";
  const client = new DiscordClient("test-secret", { fetcher: mockFetch(async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    authorization = String((init?.headers as Record<string, string>).Authorization);
    return response({ id: "100" });
  }) });
  await client.sendMessage("11", { content: "@everyone <@123>", nonce: "job-1", allowed_mentions: { parse: ["everyone"] } });
  assert.equal(authorization, "Bot test-secret");
  assert.deepEqual(sent.allowed_mentions, { parse: [], replied_user: false });
  assert.equal(sent.enforce_nonce, true);
  assert.equal(sent.nonce, "job-1");
});

test("interaction edits preserve editable flags and explicit zero without changing visibility or input", async () => {
  const cases: Array<[number | undefined, number | undefined]> = [
    [undefined, undefined],
    [64, undefined],
    [4096, undefined],
    [64 | 4096, undefined],
    [4, 4],
    [32768, 32768],
    [4 | 32768 | 64 | 4096, 4 | 32768],
    [0, 0],
  ];
  for (const [inputFlags, expectedFlags] of cases) {
    const payload = {
      content: "西格馬回覆",
      ...(inputFlags === undefined ? {} : { flags: inputFlags }),
      allowed_mentions: { parse: ["everyone"] },
    };
    const original = structuredClone(payload);
    let sent: Record<string, unknown> = {};
    const client = new DiscordClient("test-secret", { fetcher: mockFetch(async (url, init) => {
      assert.equal(url, "https://discord.com/api/v10/webhooks/app/interaction-token/messages/@original");
      assert.equal(init?.method, "PATCH");
      assert.equal(new Headers(init?.headers).has("Authorization"), false);
      sent = JSON.parse(String(init?.body));
      return response({ id: "100" });
    }) });
    await client.editOriginalInteraction("app", "interaction-token", payload);
    assert.equal(sent.flags, expectedFlags, `input flags: ${inputFlags}`);
    assert.equal(Object.hasOwn(sent, "flags"), expectedFlags !== undefined);
    assert.equal(sent.content, payload.content);
    assert.deepEqual(sent.allowed_mentions, { parse: [], replied_user: false });
    assert.deepEqual(payload, original);
  }
});

test("429 bubbles retry delay without internal retries or token leakage", async () => {
  let calls = 0;
  const client = new DiscordClient("test-secret", { fetcher: mockFetch(async () => {
    calls++;
    return response({ retry_after: 1.25, message: "rate limited test-secret", global: true }, 429);
  }) });
  await assert.rejects(client.editOriginalInteraction("app", "interaction-secret", { content: "hello" }), (error: unknown) => {
    assert.ok(error instanceof DiscordError);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterMs, 1250);
    assert.doesNotMatch(error.message, /test-secret|interaction-secret/);
    return true;
  });
  assert.equal(calls, 1);
});

test("Discord requests identify the bot and preserve 503 retry deadlines without retrying internally", async () => {
  let calls = 0;
  let userAgent = '';
  const client = new DiscordClient('test-secret', { fetcher: mockFetch(async (_url, init) => {
    calls++;
    userAgent = new Headers(init?.headers).get('User-Agent') ?? '';
    return new Response('unavailable', { status: 503, headers: { 'Retry-After': '180' } });
  }) });
  await assert.rejects(client.getMessages('11'), (error: unknown) => {
    assert.ok(error instanceof DiscordError);
    assert.equal(error.status, 503);
    assert.equal(error.retryAfterMs, 180000);
    return true;
  });
  assert.equal(calls, 1);
  assert.match(userAgent, /^DiscordBot \(https:\/\/[^,]+, [^)]+\)$/);
});

test("timeouts abort requests and return a retryable error", async () => {
  const client = new DiscordClient("test-secret", { timeoutMs: 5, fetcher: mockFetch(async (_url, init) => {
    return await new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }) });
  await assert.rejects(client.getMe(), (error: unknown) => error instanceof DiscordError && error.status === 504);
});

test("role changes touch only the requested member role and new roles have no permissions", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new DiscordClient("test-secret", { fetcher: mockFetch(async (url, init) => {
    calls.push({ url, init });
    return init?.method === "POST" ? response({ id: "role", permissions: "0" }) : new Response(null, { status: 204 });
  }) });
  await client.createRole("guild", "初醒西格馬");
  await client.addRole("guild", "user", "role");
  await client.removeRole("guild", "user", "old-role");
  assert.deepEqual(JSON.parse(String(calls[0]!.init!.body)), { name: "初醒西格馬", permissions: "0", mentionable: false, hoist: false });
  assert.match(calls[1]!.url, /\/members\/user\/roles\/role$/);
  assert.equal(calls[1]!.init!.method, "PUT");
  assert.match(calls[2]!.url, /\/members\/user\/roles\/old-role$/);
  assert.equal(calls[2]!.init!.method, "DELETE");
});

test("message pagination bounds each read to 100 and rejects ambiguous cursors", async () => {
  let requestUrl = "";
  const client = new DiscordClient("test-secret", { fetcher: mockFetch(async (url) => {
    requestUrl = url;
    return response([]);
  }) });
  await client.getMessages("11", { before: "99", limit: 9999 });
  assert.equal(new URL(requestUrl).searchParams.get("limit"), "100");
  assert.throws(() => client.getMessages("11", { before: "1", after: "2" }), /either before or after/);
});

test("all commands use sig; required options precede optional options", () => {
  assert.equal(SIG_COMMAND.name, "sig");
  assert.equal(SIG_COMMAND.options.length, 14);
  const augmentDraw = SIG_COMMAND.options.find(option => option.name === '抽增幅');
  assert.equal(augmentDraw?.description, '這把靠它了。');
  assert.equal(augmentDraw?.options, undefined);
  assert.equal(ADMIN_SUBCOMMANDS.has('抽增幅'), false);
  const imageDraw = SIG_COMMAND.options.find(option => option.name === '抽圖');
  assert.ok(imageDraw);
  assert.deepEqual(imageDraw.options?.map(option => ({ name: option.name, type: option.type, required: !!option.required, max_length: option.max_length })),
    [{ name: '成員', type: 6, required: false, max_length: undefined }, { name: '時間', type: 3, required: false, max_length: 80 }]);
  const removeImage = SIG_COMMAND.options.find(option => option.name === '撤圖');
  assert.equal(removeImage?.description, '這張先不要。');
  assert.deepEqual(removeImage?.options?.map(option => ({ name: option.name, type: option.type, required: option.required, max_length: option.max_length })),
    [{ name: '連結', type: 3, required: true, max_length: 500 }]);
  assert.deepEqual([...ADMIN_SUBCOMMANDS], ["設定", "狀態", "補文", "撤選", "撤圖", "關鍵字"]);
  for (const subcommand of SIG_COMMAND.options) {
    assert.equal(subcommand.type, 1);
    let seenOptional = false;
    for (const option of subcommand.options ?? []) {
      if (!option.required) seenOptional = true;
      else assert.equal(seenOptional, false, `${subcommand.name} has required option after optional option`);
    }
  }
});

test("management checks include Administrator and reject invalid bitfields", () => {
  assert.equal(hasManageGuild("32"), true);
  assert.equal(hasManageGuild("8"), true);
  assert.equal(hasManageGuild("1024"), false);
  assert.equal(hasManageGuild("bad"), false);
  assert.equal(hasManageGuild(undefined), false);
});

test("posts are plain text without metadata, hyperlinks or embeds, while retaining reply and mention controls", () => {
  const payload = renderPost({ id: "post123", author: "example_author", text: "**" + "西格馬".repeat(2000), url: "https://example.org/@example_author/post/post123", selectedWeek: "2026-09-14", votes: 42, imageUrl: "https://scontent.cdninstagram.com/photo.jpg" }, { marker: "sigma:job1", replyTo: "123" });
  assert.ok(payload.content!.length <= 2000);
  assert.equal(payload.embeds, undefined);
  assert.equal(payload.imageUrl, undefined);
  assert.equal(payload.message_reference!.message_id, "123");
  assert.deepEqual(payload.allowed_mentions, { parse: [], replied_user: false });
  assert.doesNotMatch(payload.content!, /post123|2026-09-14|42|sigma:job1|https:/);
  const links = renderPost({id:'A',author:'a',text:'來看 [圖片](https://example.com/photo) https://example.com/ www.example.com',url:'https://source.test'});
  assert.equal(links.content, '來看 圖片');
  assert.ok(helpMessage().content!.length <= 2000);
  for (const command of SIG_COMMAND.options) assert.ok(helpMessage().content!.includes(`/sig ${command.name}`) || command.name === '說明');
});

test("old image URLs never cause CDN reads or attachments during sends and interaction edits", async () => {
  let sends = 0;
  const client = new DiscordClient('test-secret', { fetcher: mockFetch(async (url, init) => {
    assert.ok(url.startsWith('https://discord.com/'),'must not download a photo');
    assert.equal(init?.body instanceof FormData,false);
    const body=JSON.parse(String(init?.body));
    assert.equal(body.content,'冷靜。');
    assert.equal(body.imageUrl,undefined);
    assert.equal(body.attachments,undefined);
    assert.equal(body.embeds,undefined);
    sends++;
    return response({id:'100'});
  })});
  const payload={content:'冷靜。',imageUrl:'https://scontent.cdninstagram.com/photo.jpg'};
  await client.sendMessage('11',payload);
  await client.editOriginalInteraction('app','token',payload);
  assert.equal(sends,2);
});

test("legacy image payloads are discarded regardless of their URLs", async () => {
  for(const scenario of ['unsafe','expired','oversize','overflow','html']) {
    let reads=0;
    const client=new DiscordClient('secret',{fetcher:mockFetch(async(url,init)=>{
      if(!url.startsWith('https://discord.com/')) {
        reads++;
        if(scenario==='expired') return new Response('',{status:403});
        if(scenario==='overflow') return new Response(new Uint8Array(8*1024*1024+1),{headers:{'Content-Type':'image/jpeg'}});
        return new Response('test',{headers:{'Content-Type':scenario==='html'?'text/html':'image/jpeg','Content-Length':String(8*1024*1024+1)}});
      }
      assert.deepEqual(JSON.parse(String(init?.body)),{content:'仍然沉著。',allowed_mentions:{parse:[],replied_user:false}});
      return response({id:'100'});
    })});
    await client.sendMessage('11',{content:'仍然沉著。',imageUrl:scenario==='unsafe'?'http://127.0.0.1/private':'https://scontent.cdninstagram.com/photo.jpg'});
    assert.equal(reads,0);
  }
});
