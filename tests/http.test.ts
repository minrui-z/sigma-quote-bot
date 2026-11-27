import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { handleRequest } from '../src/http.ts';
import type { Env } from '../src/types.ts';
import { createTestDb } from './helpers/d1.ts';
import { AUGMENT_POOL, RARITY_LABELS } from '../src/domain/augments.ts';

const NOW = Date.parse('2026-09-23T12:00:00Z');
async function setup(t: TestContext) {
  const db = createTestDb();
  t.after(() => db.close());
  const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('hex');
  const env: Env = {
    DB: db, TASKS: { run: async () => {} }, DISCORD_APPLICATION_ID: '10', DISCORD_GUILD_ID: '20',
    DISCORD_BOT_TOKEN: 'bot-secret', DISCORD_PUBLIC_KEY: publicKey,
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); } };
  async function signed(body: unknown, timestampMs = NOW, raw = false): Promise<Request> {
    const text = raw ? String(body) : JSON.stringify(body);
    const timestamp = String(Math.floor(timestampMs / 1000));
    const signature = Buffer.from(await crypto.subtle.sign('Ed25519', keys.privateKey, new TextEncoder().encode(timestamp + text))).toString('hex');
    return new Request('https://sigma.example/interactions', {
      method: 'POST', body: text,
      headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': timestamp },
    });
  }
  const command = (name = '段位') => ({
    id: '100', type: 2, token: 'interaction-secret', application_id: '10', guild_id: '20', channel_id: '50',
    member: { user: { id: '30' }, permissions: '0' },
    data: { name: 'sig', options: [{ name }] },
  });
  return { db, env, ctx, pending, signed, command };
}

test('health is public and exposes no settings or secrets; unknown routes are 404', async t => {
  const { env, ctx, pending } = await setup(t);
  const result = await handleRequest(new Request('https://sigma.example/health'), env, ctx, NOW);
  assert.deepEqual(await result.json(), { service: '陳秉均(機器人世界線)', ok: true });
  assert.equal((await handleRequest(new Request('https://sigma.example/nope'), env, ctx, NOW)).status, 404);
  assert.equal(pending.length, 0);
});

test('unsigned, tampered and stale requests are 401 while a signed PING is acknowledged', async t => {
  const { env, ctx, signed, pending } = await setup(t);
  assert.equal((await handleRequest(new Request('https://sigma.example/interactions', { method: 'POST', body: '{"type":1}' }), env, ctx, NOW)).status, 401);
  const request = await signed({ type: 1 });
  const tampered = new Request(request.url, { method: 'POST', headers: request.headers, body: '{ "type":1}' });
  assert.equal((await handleRequest(tampered, env, ctx, NOW)).status, 401);
  assert.equal((await handleRequest(await signed({ type: 1 }, NOW - 301_000), env, ctx, NOW)).status, 401);
  const pong = await handleRequest(await signed({ type: 1 }), env, ctx, NOW);
  assert.equal(pong.status, 200);
  assert.deepEqual(await pong.json(), { type: 1 });
  assert.equal(pending.length, 0);
});

test('malformed signed JSON and non-object payloads return 400; oversized body returns 413', async t => {
  const { env, ctx, signed } = await setup(t);
  assert.equal((await handleRequest(await signed('{broken', NOW, true), env, ctx, NOW)).status, 400);
  assert.equal((await handleRequest(await signed(null), env, ctx, NOW)).status, 400);
  assert.equal((await handleRequest(await signed([]), env, ctx, NOW)).status, 400);
  assert.equal((await handleRequest(new Request('https://sigma.example/interactions', { method: 'POST', body: 'a'.repeat(65_537) }), env, ctx, NOW)).status, 413);
});

test('a global bot REST limit still allows a signed help interaction to complete via its webhook',async t=>{
  const {env,db,ctx,signed,command,pending}=await setup(t);
  await db.prepare("INSERT INTO settings(key,value) VALUES ('discord_retry_at',?)").bind(String(Date.now()+120000)).run();
  const requests:{method:string;auth:boolean;content:string}[]=[];
  t.mock.method(globalThis,'fetch',async (input:RequestInfo|URL,init?:RequestInit)=>{
    assert.match(new URL(String(input)).pathname,/\/webhooks\/\d+\/[^/]+\/messages\/@original$/);
    requests.push({method:init!.method!,auth:new Headers(init?.headers).has('Authorization'),content:JSON.parse(String(init?.body)).content});
    return Response.json({id:'200'});
  });
  const response=await handleRequest(await signed(command('說明')),env,ctx,NOW);
  assert.equal((await response.json() as {type:number}).type,5);
  await Promise.all(pending);
  assert.equal(requests.length,1);
  assert.equal(requests[0]!.method,'PATCH');
  assert.equal(requests[0]!.auth,false);
  assert.match(requests[0]!.content,/\/sig/);
});

test('a wrong guild, DM or wrong application receives a private rejection without queued work', async t => {
  const { env, ctx, signed, command, pending, db } = await setup(t);
  for (const value of [{ ...command(), guild_id: '99' }, { ...command(), guild_id: undefined }, { ...command(), application_id: '99' }]) {
    const result = await handleRequest(await signed(value), env, ctx, NOW);
    const body = await result.json() as { type: number; data: { flags: number; content: string } };
    assert.equal(body.type, 4);
    assert.equal(body.data.flags, 64);
    assert.match(body.data.content, /設定的伺服器/);
  }
  assert.equal(pending.length, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS total FROM interaction_receipts').first<{ total: number }>())!.total, 0);
});

test('a signed sig command defers immediately and duplicate receipts produce one response edit', async t => {
  const { env, ctx, signed, command, pending, db } = await setup(t);
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Response.json({ id: '999' });
  }) as unknown as typeof fetch;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await handleRequest(await signed(command()), env, ctx, NOW);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { type: 5, data: { allowed_mentions: { parse: [], replied_user: false } } });
    }
    await Promise.all(pending);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\/webhooks\/10\/interaction-secret\/messages\/@original$/);
    assert.equal(calls[0]!.init!.method, 'PATCH');
    const payload = JSON.parse(String(calls[0]!.init!.body));
    assert.match(payload.content, /初醒西格馬/);
    assert.deepEqual(payload.allowed_mentions, { parse: [], replied_user: false });
    const receipts = (await db.prepare('SELECT * FROM interaction_receipts').all()).results;
    assert.deepEqual(receipts, [{ id: '100', received_at: NOW }]);
    assert.doesNotMatch(JSON.stringify(receipts), /secret/);
  } finally { globalThis.fetch = originalFetch; }
});

test('a new signed command prunes expired receipts at most once per active hour', async t => {
  const { db, env, ctx, signed, command, pending } = await setup(t);
  const hour = 3_600_000;
  const insert = db.prepare('INSERT INTO interaction_receipts VALUES (?,?)');
  await insert.bind('expired', NOW - 24 * hour - 1).run();
  await insert.bind('boundary', NOW - 24 * hour).run();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => Response.json({ id: '999' });
  async function invoke(name: string, id: string, at: number) {
    await handleRequest(await signed({ ...command(name), id }, at), env, ctx, at);
    await Promise.all(pending);
  }
  async function ids() {
    const { results } = await db.prepare('SELECT id FROM interaction_receipts ORDER BY id').all<{ id: string }>();
    return results.map(row => row.id);
  }
  await invoke('說明', '100', NOW);
  assert.deepEqual(await ids(), ['100', 'boundary']);
  await invoke('段位', '101', NOW + hour - 1);
  assert.deepEqual(await ids(), ['100', '101', 'boundary']);
  await invoke('段位', '101', NOW + hour); // A retry of an existing receipt has no side effects.
  assert.deepEqual(await ids(), ['100', '101', 'boundary']);
  await invoke('群雄榜', '102', NOW + hour);
  assert.deepEqual(await ids(), ['100', '101', '102']);
});

test('admin subcommands defer privately and unprivileged users cannot mutate settings', async t => {
  const { env, ctx, signed, command, pending, db } = await setup(t);
  const originalFetch = globalThis.fetch;
  let content = '';
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    content = JSON.parse(String(init!.body)).content;
    return Response.json({ id: '999' });
  }) as unknown as typeof fetch;
  try {
    const result = await handleRequest(await signed(command('設定')), env, ctx, NOW);
    assert.equal((await result.json() as { data: { flags: number } }).data.flags, 64);
    await Promise.all(pending);
    assert.match(content, /管理伺服器/);
    const settings = (await db.prepare('SELECT * FROM settings').all()).results;
    assert.deepEqual(settings, [{ key: 'archaeology_enabled', value: 'true' }, { key: 'ambient_enabled', value: 'false' }]);
  } finally { globalThis.fetch = originalFetch; }
});

for(const chaos of [false,true])test(`an augment command returns a public ${chaos?'two-card chaos':'rarity-labelled'} result and duplicate delivery does not draw or edit again`, async t => {
  const {env,ctx,signed,command,pending,db}=await setup(t);
  const previous=globalThis.fetch;
  const priorRandom=Object.getOwnPropertyDescriptor(crypto,'getRandomValues');
  const chaosIndex=AUGMENT_POOL.findIndex(augment=>augment.id===1243);
  const initialTicket=AUGMENT_POOL.slice(0,chaosIndex).reduce((sum,augment)=>sum+augment.weight,0);
  const samples=chaos?[initialTicket,0,0]:[0];let randomReads=0;
  Object.defineProperty(crypto,'getRandomValues',{configurable:true,value:(array:Uint32Array)=>{assert.ok(randomReads<samples.length);array[0]=samples[randomReads++]!;return array;}});
  let edits=0;
  globalThis.fetch=(async(value:string,init?:RequestInit)=>{
    assert.equal(new URL(String(value)).pathname,'/api/v10/webhooks/10/interaction-secret/messages/@original');
    assert.equal(init?.method,'PATCH');
    const body=JSON.parse(String(init.body));
    const first=AUGMENT_POOL[0]!;
    assert.equal(body.content,chaos?`質變：【彩】${first.name}\n質變：【金】${AUGMENT_POOL[1]!.name}`:`【${RARITY_LABELS[first.rarity]}】${first.name}`);
    assert.deepEqual(body.allowed_mentions,{parse:[],replied_user:false});
    assert.equal(body.flags,undefined);assert.equal(body.embeds,undefined);assert.equal(body.attachments,undefined);
    edits++;return Response.json({id:'999'});
  }) as typeof fetch;
  try{
    for(let attempt=0;attempt<2;attempt++){
      const response=await handleRequest(await signed(command('抽增幅')),env,ctx,NOW);
      assert.deepEqual(await response.json(),{type:5,data:{allowed_mentions:{parse:[],replied_user:false}}});
      await Promise.all(pending);
    }
    assert.equal(edits,1);assert.equal(randomReads,samples.length);
    for(const table of ['outbox','draw_history','draw_responses','members','xp_events','post_messages']){
      assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{n:number}>())!.n,0,table);
    }
  }finally{globalThis.fetch=previous;if(priorRandom)Object.defineProperty(crypto,'getRandomValues',priorRandom);else delete (crypto as unknown as Record<string,unknown>).getRandomValues;}
});

for(const specifiedMember of [undefined,'80'])test(`image draws send the durable ${specifiedMember?'specified non-potato':'random potato'} result immediately and remove the private loading response`, async t => {
  const { env, ctx, signed, command, pending, db } = await setup(t);
  await db.prepare(`INSERT INTO posts(id,author,text,url,kind,first_seen,status)
    VALUES ('discord:200','30','','https://discord.com/channels/20/50/200','quote',?,'posted')`).bind(NOW).run();
  await db.prepare(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES ('discord:200','20','50','200','30','成員',?,?,0,1)`).bind(NOW,NOW).run();
  await db.prepare(`INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position)
    VALUES ('discord:200','201','image.png','image/png',3,0)`).run();
  const input={...command('抽圖'),data:{name:'sig',options:[{name:'抽圖',options:[{name:'時間',value:'下班後'},...(specifiedMember?[{name:'成員',value:specifiedMember}]:[])]}]}};
  const old=globalThis.fetch;const requests:string[]=[];let sends=0,deleted=0;
  globalThis.fetch=(async (value:string,init?:RequestInit)=>{
    const url=new URL(String(value)),path=url.pathname;requests.push(`${init?.method??'GET'} ${path}`);
    if(url.hostname==='cdn.discordapp.com')return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
    if(path==='/api/v10/guilds/20/roles')return Response.json([{id:'60',name:'馬鈴薯',position:1,permissions:'0',managed:false}]);
    if(path==='/api/v10/guilds/20/members')return Response.json([{user:{id:'70'},roles:['60']},{user:{id:'71',bot:true},roles:['60']}]);
    if(path===`/api/v10/guilds/20/members/${specifiedMember??'70'}`)return Response.json({user:{id:specifiedMember??'70'},roles:specifiedMember?[]:['60']});
    if(path==='/api/v10/channels/50/messages/200')return Response.json({id:'200',channel_id:'50',author:{id:'30'},content:'',timestamp:new Date(NOW).toISOString(),edited_timestamp:null,attachments:[{id:'201',filename:'image.png',content_type:'image/png',size:3,url:'https://cdn.discordapp.com/attachments/50/201/image.png'}]});
    if(path==='/api/v10/channels/50/messages'&&init?.method==='POST'){
      sends++;assert.ok(init.body instanceof FormData);const body=JSON.parse(String(init.body.get('payload_json')));
      assert.equal(body.content,`<@${specifiedMember??'70'}>的下班後belike:`);
      assert.deepEqual(body.allowed_mentions,{parse:[],users:[specifiedMember??'70'],replied_user:false});
      assert.equal(body.attachments.length,1);assert.equal(body.enforce_nonce,true);
      return Response.json({id:'999',channel_id:'50',author:{id:'10',bot:true},content:body.content,timestamp:new Date(NOW).toISOString(),edited_timestamp:null,nonce:body.nonce,attachments:[{id:'301',filename:'image.png',content_type:'image/png',size:3}]});
    }
    assert.equal(path,'/api/v10/webhooks/10/interaction-secret/messages/@original');
    assert.equal(init?.method,'DELETE','success must remove loading instead of editing it to an acknowledgement');
    deleted++;return new Response(null,{status:204});
  }) as typeof fetch;
  try {
    for(let attempt=0;attempt<2;attempt++){
      const response=await handleRequest(await signed(input),env,ctx,NOW);
      assert.deepEqual(await response.json(),{type:5,data:{flags:64,allowed_mentions:{parse:[],replied_user:false}}});
      await Promise.all(pending);
    }
    const jobs=(await db.prepare("SELECT kind,channel_id,payload,status FROM outbox WHERE kind='image_draw'").all<{kind:string;channel_id:string;payload:string;status:string}>()).results;
    assert.equal(jobs.length,1);assert.equal(jobs[0]!.status,'sent');assert.equal(jobs[0]!.channel_id,'50');
    const payload=JSON.parse(jobs[0]!.payload);
    assert.equal(payload.targetUserId,specifiedMember??'70');assert.equal(payload.roleId,specifiedMember?null:'60');assert.equal(payload.period,'下班後');
    assert.equal(payload.memberSpecified??false,!!specifiedMember);
    assert.equal(payload.quotePart.content,`<@${specifiedMember??'70'}>的下班後belike:`);assert.deepEqual(payload.quotePart.sourceAttachmentIds,['201']);
    assert.equal(payload.quotePart.attachments.length,1);assert.equal(sends,1);assert.ok(deleted>=1);
    assert.equal(requests.some(request=>request.startsWith('PATCH ')),false);
    if(specifiedMember)assert.equal(requests.some(request=>request.endsWith('/roles')||request.endsWith('/members')),false);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM draw_history').first<{n:number}>())!.n,0);
    assert.deepEqual(await db.prepare('SELECT post_id,kind FROM post_messages').first(),{post_id:'discord:200',kind:'image_draw'});
    assert.doesNotMatch(JSON.stringify(jobs),/interaction-secret|bot-secret|cdn\.discordapp/);
  } finally {globalThis.fetch=old;}
});

for(const missingImage of [false,true])test(`image draw ${missingImage?'missing-image cancellation':'temporary upload failure'} clears loading silently and preserves the durable outcome`,async t=>{
  const {env,ctx,signed,command,pending,db}=await setup(t);
  await db.prepare(`INSERT INTO posts(id,author,text,url,kind,first_seen,status)
    VALUES ('discord:200','30','','https://discord.com/channels/20/50/200','quote',?,'posted')`).bind(NOW).run();
  await db.prepare(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES ('discord:200','20','50','200','30','成員',?,?,0,1)`).bind(NOW,NOW).run();
  await db.prepare(`INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position)
    VALUES ('discord:200','201','image.png','image/png',3,0)`).run();
  const input={...command('抽圖'),data:{name:'sig',options:[{name:'抽圖',options:[{name:'成員',value:'80'}]}]}};
  const old=globalThis.fetch;const calls:string[]=[];
  globalThis.fetch=(async(value:string,init?:RequestInit)=>{
    const url=new URL(String(value)),path=url.pathname;calls.push(`${init?.method??'GET'} ${path}`);
    if(url.hostname==='cdn.discordapp.com')return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
    if(path==='/api/v10/guilds/20/members/80')return Response.json({user:{id:'80'},roles:[]});
    if(path==='/api/v10/channels/50/messages/200')return Response.json({id:'200',channel_id:'50',author:{id:'30'},content:'',timestamp:new Date(NOW).toISOString(),edited_timestamp:null,attachments:missingImage?[]:[{id:'201',filename:'image.png',content_type:'image/png',size:3,url:'https://cdn.discordapp.com/attachments/50/201/image.png'}]});
    if(path==='/api/v10/channels/50/messages'&&init?.method==='POST')return Response.json({message:'temporary failure'},{status:503});
    assert.equal(path,'/api/v10/webhooks/10/interaction-secret/messages/@original');assert.equal(init?.method,'DELETE');
    return new Response(null,{status:204});
  }) as typeof fetch;
  try{
    const response=await handleRequest(await signed(input),env,ctx,NOW);
    assert.equal((await response.json() as {data:{flags:number}}).data.flags,64);
    await Promise.all(pending);
    const job=await db.prepare("SELECT status,attempts FROM outbox WHERE id='image-draw:100'").first();
    assert.deepEqual(job,missingImage?{status:'cancelled',attempts:0}:{status:'uncertain',attempts:1});
    assert.equal(calls.filter(call=>call.startsWith('POST ')).length,missingImage?0:1);
    assert.equal(calls.filter(call=>call.startsWith('DELETE ')).length,1);
    assert.equal(calls.some(call=>call.startsWith('PATCH ')),false);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE kind='notice' AND status<>'suppressed'").first<{n:number}>())!.n,0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM draw_history').first<{n:number}>())!.n,0);
  }finally{globalThis.fetch=old;}
});

test('a signed draw resumes an existing receipt, saves its response mapping, and does not redraw after success', async t => {
  const { env, ctx, signed, command, pending, db } = await setup(t);
  await db.prepare(`INSERT INTO posts(id,author,text,url,kind,first_seen)
    VALUES ('A','30','我有自己的節奏','https://discord.com/channels/20/50/123','quote',?)`).bind(NOW).run();
  await db.prepare(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES('A','20','50','123','30','成員',?,?,0,1)`).bind(NOW, NOW).run();
  // Simulate a Worker stopping immediately after claiming the interaction.
  await db.prepare('INSERT INTO interaction_receipts(id,received_at) VALUES (?,?)').bind('100', NOW).run();
  const originalFetch = globalThis.fetch;
  let edits = 0;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    assert.equal(init!.method, 'PATCH');
    edits++;
    const payload = JSON.parse(String(init!.body));
    assert.equal(payload.postId, undefined);
    assert.equal(payload.content, '我有自己的節奏');
    assert.deepEqual(await db.prepare('SELECT post_id,status FROM draw_responses').first(), { post_id: 'A', status: 'pending' });
    return Response.json({ id: '999', channel_id: '50', author: { id: '10', bot: true }, content: payload.content,
      timestamp: new Date(NOW + 100).toISOString(), edited_timestamp: null, interaction_metadata: { id: '100', type: 2 } });
  }) as typeof fetch;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await handleRequest(await signed(command('抽籤')), env, ctx, NOW);
      assert.equal((await response.json() as { type: number }).type, 5);
      await Promise.all(pending);
    }
    assert.equal(edits, 1);
    assert.deepEqual(await db.prepare('SELECT post_id,message_id,status FROM draw_responses').first(), { post_id: 'A', message_id: '999', status: 'sent' });
    assert.deepEqual(await db.prepare('SELECT post_id,message_id,kind FROM post_messages').first(), { post_id: 'A', message_id: '999', kind: 'draw' });
    assert.deepEqual(await db.prepare('SELECT post_id,cycle FROM draw_history').first(), { post_id: 'A', cycle: 1 });
    assert.doesNotMatch(JSON.stringify((await db.prepare('SELECT * FROM draw_responses').all()).results), /secret|token/);
  } finally { globalThis.fetch = originalFetch; }
});

test('operational failures never post error text and delete only a Discord loading placeholder', async t => {
  const { env, ctx, signed, command, pending, db } = await setup(t);
  db.sqlite.exec('DROP TABLE members');
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls.push(init?.method ?? 'GET');
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    assert.equal(init?.method, 'GET', 'a database failure must not send a public error PATCH');
    return Response.json({ id: '999', flags: 128, content: '', channel_id: '50', author: { id: '10', bot: true }, timestamp: new Date(NOW).toISOString(), edited_timestamp: null });
  }) as typeof fetch;
  try {
    const response = await handleRequest(await signed(command()), env, ctx, NOW);
    assert.equal((await response.json() as { type: number }).type, 5);
    await Promise.all(pending);
    assert.deepEqual(calls, ['GET', 'DELETE']);
    assert.equal((await db.prepare("SELECT * FROM outbox WHERE kind='notice'").all()).results.length, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('an uncertain Discord edit never deletes a successfully delivered actual message', async t => {
  const { env, ctx, signed, command, pending } = await setup(t);
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  let delivered = '';
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls.push(init?.method ?? 'GET');
    if (init?.method === 'PATCH') {
      delivered = JSON.parse(String(init.body)).content;
      assert.match(delivered, /初醒西格馬/);
      return Response.json({ message: 'temporary service failure' }, { status: 503 });
    }
    assert.equal(init?.method, 'GET', 'a delivered result must never be deleted or overwritten by an error');
    return Response.json({ id: '999', flags: 0, content: delivered, channel_id: '50', author: { id: '10', bot: true }, timestamp: new Date(NOW).toISOString(), edited_timestamp: null });
  }) as typeof fetch;
  try {
    await handleRequest(await signed(command()), env, ctx, NOW);
    await Promise.all(pending);
    assert.deepEqual(calls, ['PATCH', 'GET']);
  } finally { globalThis.fetch = originalFetch; }
});
