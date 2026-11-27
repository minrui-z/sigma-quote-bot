import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { DRAW_POOL_SELECT, handleInteraction, type SigmaInteraction } from '../src/interactions.ts';
import { DiscordClient, type DiscordRole } from '../src/discord/client.ts';
import { SIGMA_TIERS } from '../src/domain/xp.ts';
import { AUGMENT_NAMES, AUGMENT_WEIGHTS, AUGMENT_TOTAL_WEIGHT, CUSTOM_AUGMENT_NAMES } from '../src/domain/augments.ts';
import { Store } from '../src/store.ts';
import type { Env } from '../src/types.ts';
import { createTestStore } from './helpers/d1.ts';
import { queueQuoteCandidate, scanQuotes } from '../src/quotes/index.ts';

const NOW = Date.parse('2026-09-23T12:00:00Z');
function context(t: TestContext) {
  const store = createTestStore();
  t.after(() => store.db.close());
  const env: Env = {
    DB: store.db, TASKS: { run: async () => {} }, DISCORD_APPLICATION_ID: '10', DISCORD_GUILD_ID: '20',
    DISCORD_PUBLIC_KEY: 'a'.repeat(64), DISCORD_BOT_TOKEN: 'secret-must-not-appear',
  };
  const discord = new DiscordClient('fake', { fetcher: (async () => { throw new Error('unexpected network'); }) as typeof fetch });
  return { store, env, discord };
}
function interaction(command: string, values: Record<string, string | number> = {}, admin = false): SigmaInteraction {
  return {
    guild_id: '20', member: { user: { id: '30' }, permissions: admin ? '32' : '0' },
    data: { name: 'sig', options: [{ name: command, options: Object.entries(values).map(([name, value]) => ({ name, value })) }] },
  };
}
async function seedPost(store: Store, id = 'ABC', featured = true, votes = 9, selectedAt = NOW) {
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,message_id,channel_id,delivered_at,week)
    VALUES (?,'99','怕鬼的西格馬在黑夜散步',?,'quote',?,'posted',?,'50',?,'2026-09-21')`, [id, `https://discord.com/channels/20/50/msg-${id}`, NOW, `msg-${id}`, NOW]);
  await store.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES (?,'20','50',?,'99','某位成員',?,?,0,1)`, [id, `msg-${id}`, NOW, NOW]);
  if (featured) await store.run('INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,\'2026-09-14\',?,?)', [id, votes, selectedAt]);
}

test('wrong guild and every management command reject before reading or changing state', async t => {
  const { store, env, discord } = context(t);
  for (const command of ['設定', '狀態', '補文', '撤選', '撤圖', '關鍵字']) {
    const result = await handleInteraction(interaction(command), env, store, discord, NOW);
    assert.match(result.content!, /管理伺服器/);
    assert.equal(result.flags, 64);
  }
  const wrong = interaction('抽籤'); wrong.guild_id = '99';
  assert.match((await handleInteraction(wrong, env, store, discord, NOW)).content!, /設定的伺服器/);
  assert.equal(store.queries, 0);
});

test('an ordinary member draws each custom augment as plain text without changing quote, image, XP or role data', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store);
  await store.run("INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES('ABC','201','saved.png','image/png',3,0)");
  await store.run("INSERT INTO draw_history(post_id,cycle,drawn_at) VALUES('ABC',2,?)", [NOW]);
  await store.run("INSERT INTO xp_events(id,user_id,kind,day,at,xp) VALUES('chat:keep','30','chat','2026-09-23',?,5)", [NOW]);
  await store.run("INSERT INTO tier_roles(tier,role_id) VALUES(1,'40')");
  await store.enqueue('image-draw:keep','image_draw','50',{postId:'ABC',attachmentId:'201'},NOW);
  const tables=['posts','quote_sources','quote_media','draw_history','draw_responses','post_messages','members','xp_events','tier_roles','outbox','settings'];
  const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async table=>[table,await store.all(`SELECT * FROM ${table} ORDER BY rowid`)])));
  const before=await snapshot();
  const previous=Object.getOwnPropertyDescriptor(crypto,'getRandomValues');
  let selected=0,randomReads=0;
  assert.deepEqual([...CUSTOM_AUGMENT_NAMES],['海水過濾器','電鰻發電機','河豚製氧機','鯊魚攪拌機']);
  Object.defineProperty(crypto,'getRandomValues',{configurable:true,value:(array:Uint32Array)=>{assert.equal(array.length,1);array[0]=selected;randomReads++;return array;}});
  try {
    for(const expected of CUSTOM_AUGMENT_NAMES) {
      const index=AUGMENT_NAMES.indexOf(expected);
      assert.ok(index>=0);assert.ok(AUGMENT_WEIGHTS[index]!>0);
      selected=AUGMENT_WEIGHTS.slice(0,index).reduce((sum,weight)=>sum+weight,0);
      assert.ok(selected>=0&&selected<AUGMENT_TOTAL_WEIGHT);
      const result=await handleInteraction(interaction('抽增幅'),env,store,discord,NOW);
      assert.equal(result.content,`【瘋狂水世界】${expected}`);
      assert.equal(result.flags,undefined);
      assert.deepEqual(result.allowed_mentions,{parse:[],replied_user:false});
      assert.equal(result.postId,undefined);assert.equal(result.embeds,undefined);assert.equal(result.files,undefined);
    }
  } finally {
    if(previous)Object.defineProperty(crypto,'getRandomValues',previous);
    else delete (crypto as unknown as Record<string,unknown>).getRandomValues;
  }
  assert.equal(randomReads,CUSTOM_AUGMENT_NAMES.length);
  assert.deepEqual(await snapshot(),before);
});

test('augment draws respect maintenance without rolling a result or requesting Discord', async t => {
  const { store, env, discord } = context(t);
  await store.set('maintenance_mode','true');
  const previous=Object.getOwnPropertyDescriptor(crypto,'getRandomValues');
  Object.defineProperty(crypto,'getRandomValues',{configurable:true,value:()=>{throw Error('maintenance must not roll');}});
  try {
    const result=await handleInteraction(interaction('抽增幅'),env,store,discord,NOW);
    assert.equal(result.flags,64);
    assert.match(result.content!,/整理一下/);
  } finally {
    if(previous)Object.defineProperty(crypto,'getRandomValues',previous);
    else delete (crypto as unknown as Record<string,unknown>).getRandomValues;
  }
});

test('admin status privately shows suppressed diagnostics without counting them as queued work', async t => {
  const {store,env,discord}=context(t);
  await store.alert('source','Browser Run HTTP 422：網頁載入或操作逾時。',{},NOW);
  const result=await handleInteraction(interaction('狀態',{},true),env,store,discord,NOW);
  assert.equal(result.flags,64);
  assert.match(result.content!,/後台最近紀錄.*Browser Run HTTP 422/);
  assert.match(result.content!,/發送／角色待辦 0/);
});

test('draw and hall exclude withdrawn posts and handle an empty library', async t => {
  const { store, env, discord } = context(t);
  assert.match((await handleInteraction(interaction('抽籤'), env, store, discord, NOW)).content!, /沒東西能抽/);
  await seedPost(store, 'active');
  await seedPost(store, 'inactive');
  await store.run('UPDATE featured SET active=0 WHERE post_id=?', ['inactive']);
  await store.run("UPDATE posts SET status='excluded' WHERE id='inactive'");
  await store.run("UPDATE posts SET text='已撤選的另一則內容' WHERE id='inactive'");
  const draw = await handleInteraction(interaction('抽籤'), env, store, discord, NOW);
  assert.equal(draw.content, '怕鬼的西格馬在黑夜散步');
  assert.equal(draw.embeds, undefined);
  assert.doesNotMatch(draw.content!, /https:|active|識別碼/);
  const hall = await handleInteraction(interaction('殿堂'), env, store, discord, NOW);
  assert.match(hall.content!, /怕鬼的西格馬在黑夜散步/);
  assert.doesNotMatch(hall.content!, /已撤選|https:|active|識別碼/);
  assert.match((await handleInteraction(interaction('殿堂', { 頁數: -1 }), env, store, discord, NOW)).content!, /頁數必須/);
});

test('draw excludes legacy Threads baseline posts and admits unfeatured collected quotes', async t => {
  const { store, env, discord } = context(t);
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,published_at)
    VALUES ('baseline','example_author','命運尚未投票，我已踏入深淵','https://example.org/@example_author/post/baseline','quote',?,'baseline','2026-09-23T11:00:00Z')`, [NOW]);
  assert.match((await handleInteraction(interaction('抽籤'), env, store, discord, NOW)).content!, /沒東西能抽/);
  await seedPost(store, 'new-quote', false);
  const result = await handleInteraction(interaction('抽籤'), env, store, discord, NOW);
  assert.equal(result.content, '怕鬼的西格馬在黑夜散步');
  assert.equal(result.embeds, undefined);
  assert.doesNotMatch(result.content!, /https:|baseline|識別碼/);
});

test('draw remembers the previous selection across fresh Store instances and allows it again after another post', async t => {
  const { store, env, discord } = context(t);
  for (const id of ['first', 'second']) {
    await seedPost(store, id, false);
    await store.run('UPDATE posts SET text=? WHERE id=?', [`來自${id}的禁語`, id]);
  }
  await store.set('draw_last_post_id', 'first');
  for (const expected of ['second', 'first', 'second', 'first']) {
    const restored = new Store(store.db);
    const result = await handleInteraction(interaction('抽籤'), env, restored, discord, NOW);
    assert.equal(result.content, `來自${expected}的禁語`);
    assert.equal((await restored.settings()).draw_last_post_id, expected);
  }
});

test('simultaneous draws share one atomic previous-selection sequence across members', async t => {
  const { store, env, discord } = context(t);
  for (const id of ['first', 'second']) {
    await seedPost(store, id, false);
    await store.run('UPDATE posts SET text=? WHERE id=?', [`禁語${id}`, id]);
  }
  await store.set('draw_last_post_id', 'first');
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => {
    const request = interaction('抽籤');
    request.member!.user!.id = String(100 + index);
    return handleInteraction(request, env, new Store(store.db), discord, NOW);
  }));
  assert.deepEqual(results.map(result => result.content), Array.from({ length: 12 }, (_, index) => `禁語${index % 2 === 0 ? 'second' : 'first'}`));
  assert.equal((await store.settings()).draw_last_post_id, 'first');
});

test('a one-post pool remains drawable and an empty pool preserves previous selection history', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store, 'only', false);
  await store.set('draw_last_post_id', 'only');
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await handleInteraction(interaction('抽籤'), env, store, discord, NOW);
    assert.equal(result.content, '怕鬼的西格馬在黑夜散步');
    assert.equal((await store.settings()).draw_last_post_id, 'only');
  }
  await handleInteraction(interaction('撤選', { 貼文: 'only' }, true), env, store, discord, NOW);
  const empty = await handleInteraction(interaction('抽籤'), env, store, discord, NOW);
  assert.match(empty.content!, /沒東西能抽/);
  assert.equal((await store.settings()).draw_last_post_id, 'only');
});

test('a withdrawn previous selection does not block remaining posts or return to the draw pool', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store, 'withdrawn');
  await seedPost(store, 'remaining', false);
  await store.run("UPDATE posts SET text='倖存者的禁語' WHERE id='remaining'");
  await store.set('draw_last_post_id', 'withdrawn');
  await handleInteraction(interaction('撤選', { 貼文: 'withdrawn' }, true), env, store, discord, NOW);
  const result = await handleInteraction(interaction('抽籤'), env, store, discord, NOW);
  assert.equal(result.content, '倖存者的禁語');
  assert.equal((await store.settings()).draw_last_post_id, 'remaining');
});

test('draw pool includes every collected quote, including old and retired hall quotes, exactly once', async t => {
  const { store } = context(t);
  for (let day = 1; day <= 8; day++) {
    const id = `day-${day}`;
    await seedPost(store, id, [1, 7, 8].includes(day));
    await store.run('UPDATE posts SET published_at=?,first_seen=? WHERE id=?', [
      `2026-09-${String(day).padStart(2, '0')}T12:00:00Z`, NOW + (9 - day) * 1000, id,
    ]);
  }
  await store.run("UPDATE featured SET active=0,retired=1 WHERE post_id='day-1'");
  const rows = await store.all<{ id: string }>(DRAW_POOL_SELECT);
  assert.deepEqual(rows.map(row => row.id).sort(), Array.from({ length: 8 }, (_, i) => `day-${i + 1}`));
  assert.equal(new Set(rows.map(row => row.id)).size, 8);
});

test('draw pool excludes withdrawn or unavailable quotes while accepting every server author', async t => {
  const { store } = context(t);
  await seedPost(store, 'safe', false);
  await seedPost(store, 'withdrawn');
  await seedPost(store, 'excluded');
  await seedPost(store, 'other-author');
  await seedPost(store, 'missing-image', false);
  await store.run("UPDATE posts SET status='excluded' WHERE id='withdrawn'");
  await store.run("UPDATE posts SET status='excluded' WHERE id='excluded'");
  await store.run("UPDATE posts SET author='someone_else' WHERE id='other-author'");
  await store.run("UPDATE quote_sources SET media_missing=1 WHERE post_id='missing-image'");
  const rows = await store.all<{ id: string }>(DRAW_POOL_SELECT);
  assert.deepEqual(rows.map(row => row.id).sort(), ['other-author','safe']);
});

test('publication age and missing dates never restrict the collected quote pool', async t => {
  const { store } = context(t);
  for (const [id, published, seen] of [
    ['earliest', '2026-09-20T10:00:00+08:00', NOW + 100],
    ['latest', '2026-09-20T03:00:00Z', NOW],
    ['unknown-old', null, NOW - 100],
    ['unknown-a', null, NOW],
    ['unknown-b', null, NOW],
    ['unknown-new', 'invalid-date', NOW + 100],
  ] as const) {
    await seedPost(store, id, false);
    await store.run('UPDATE posts SET published_at=?,first_seen=? WHERE id=?', [published, seen, id]);
  }
  const first = await store.all<{ id: string }>(DRAW_POOL_SELECT);
  const second = await store.all<{ id: string }>(DRAW_POOL_SELECT);
  assert.deepEqual(first.map(row => row.id).sort(), ['earliest', 'latest', 'unknown-a', 'unknown-b', 'unknown-new', 'unknown-old']);
  assert.deepEqual(second.map(row => row.id), first.map(row => row.id));
  await store.run("UPDATE posts SET published_at='2026-09-20T02:30:00Z' WHERE id IN ('unknown-a','unknown-b','unknown-new','unknown-old')");
  const dated = await store.all<{ id: string }>(DRAW_POOL_SELECT);
  assert.ok(dated.some(row => row.id === 'latest'));
  assert.ok(dated.some(row => row.id === 'earliest'));
});

test('every post is drawn once per shared cycle across fresh Store instances with no boundary repeat', async t => {
  const { store, env, discord } = context(t);
  for (const id of ['one', 'two', 'three', 'four']) {
    await seedPost(store, id, false);
    await store.run('UPDATE posts SET text=? WHERE id=?', [id, id]);
  }
  let previous: string | undefined;
  for (let cycle = 1; cycle <= 3; cycle++) {
    const drawn: string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = await handleInteraction(interaction('抽籤'), env, new Store(store.db), discord, NOW + cycle);
      assert.notEqual(result.content, previous);
      previous = result.content!;
      drawn.push(result.content!);
    }
    assert.deepEqual(drawn.sort(), ['four', 'one', 'three', 'two']);
    assert.deepEqual(await store.all('SELECT cycle,COUNT(*) AS total FROM draw_history GROUP BY cycle'), [{ cycle, total: 4 }]);
  }
});

test('newly collected quotes enter the unfinished cycle before previously drawn quotes can repeat', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store, 'first', false);
  await store.run("UPDATE posts SET text='first' WHERE id='first'");
  assert.equal((await handleInteraction(interaction('抽籤'), env, store, discord, NOW)).content, 'first');
  for (const id of ['new-one', 'new-two']) {
    await seedPost(store, id, false);
    await store.run("UPDATE posts SET text=? WHERE id=?", [id, id]);
  }
  const next = [];
  for (let i = 0; i < 2; i++) next.push((await handleInteraction(interaction('抽籤'), env, store, discord, NOW + i)).content!);
  assert.deepEqual(next.sort(), ['new-one', 'new-two']);
  assert.deepEqual(await store.all('SELECT cycle,COUNT(*) AS total FROM draw_history GROUP BY cycle'), [{ cycle: 1, total: 3 }]);
});

test('withdrawn undrawn posts do not prevent a completed pool from starting another cycle', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store, 'keep', false);
  await store.run("UPDATE posts SET text='keep' WHERE id='keep'");
  await handleInteraction(interaction('抽籤'), env, store, discord, NOW);
  await seedPost(store, 'remove', false);
  await handleInteraction(interaction('撤選', { 貼文: 'remove' }, true), env, store, discord, NOW);
  assert.equal((await handleInteraction(interaction('抽籤'), env, store, discord, NOW)).content, 'keep');
  assert.deepEqual(await store.one('SELECT post_id,cycle FROM draw_history'), { post_id: 'keep', cycle: 2 });
});

test('a failure saving the previous draw rolls back the selected cycle receipt', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store, 'only', false);
  store.db.sqlite.exec("CREATE TRIGGER reject_draw BEFORE INSERT ON settings WHEN NEW.key='draw_last_post_id' BEGIN SELECT RAISE(ABORT,'draw state failure'); END;");
  await assert.rejects(handleInteraction(interaction('抽籤'), env, store, discord, NOW), /draw state failure/);
  assert.equal(await store.one('SELECT * FROM draw_history'), null);
  store.db.sqlite.exec('DROP TRIGGER reject_draw');
  await handleInteraction(interaction('抽籤'), env, store, discord, NOW);
  assert.deepEqual(await store.one('SELECT post_id,cycle FROM draw_history'), { post_id: 'only', cycle: 1 });
});

test('actual workerd D1 serializes concurrent full-cycle draws and keeps their history across Store instances', async t => {
  const { store, env, discord } = context(t);
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default { fetch() { return new Response("local draw test"); } };',
    compatibilityDate: '2026-09-21',
    cf: false,
    d1Databases: ['DB'],
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  // Reuse the schema created by every checked-in migration, preserving complete
  // trigger statements instead of incorrectly splitting SQL on semicolons.
  const schema = await store.all<{ sql: string }>(`SELECT sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name`);
  await db.batch(schema.map(row => db.prepare(row.sql)));
  await db.batch([
    db.prepare('CREATE TABLE draw_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,post_id TEXT,cycle INTEGER)'),
    db.prepare('CREATE TRIGGER audit_draw_insert AFTER INSERT ON draw_history BEGIN INSERT INTO draw_audit(post_id,cycle) VALUES(NEW.post_id,NEW.cycle); END'),
    db.prepare('CREATE TRIGGER audit_draw_update AFTER UPDATE ON draw_history BEGIN INSERT INTO draw_audit(post_id,cycle) VALUES(NEW.post_id,NEW.cycle); END'),
  ]);
  const d1 = db as unknown as D1Database;
  const actual = new Store(d1, 1000);
  const actualEnv = { ...env, DB: d1 };
  const ids = Array.from({ length: 8 }, (_, i) => `post-${i}`);
  for (const id of ids) {
    await seedPost(actual, id, true);
    await actual.run('UPDATE posts SET text=? WHERE id=?', [id, id]);
  }
  const results = await Promise.all(Array.from({ length: 24 }, (_, i) => {
    const request = interaction('抽籤');
    request.member!.user!.id = String(100 + i);
    return handleInteraction(request, actualEnv, new Store(d1), discord, NOW + i);
  }));
  const audit = await actual.all<{ post_id: string; cycle: number }>('SELECT post_id,cycle FROM draw_audit ORDER BY seq');
  assert.equal(audit.length, 24);
  assert.ok(results.every(result => ids.includes(result.content!)));
  for (let cycle = 1; cycle <= 3; cycle++) {
    assert.deepEqual(audit.filter(row => row.cycle === cycle).map(row => row.post_id).sort(), ids);
  }
  for (let i = 1; i < audit.length; i++) assert.notEqual(audit[i]!.post_id, audit[i - 1]!.post_id);
  assert.deepEqual(await actual.all('SELECT cycle,COUNT(*) AS total FROM draw_history GROUP BY cycle'), [{ cycle: 3, total: 8 }]);
  const restored = new Store(d1);
  const next = await handleInteraction(interaction('抽籤'), actualEnv, restored, discord, NOW + 100);
  assert.notEqual(next.content, audit.at(-1)!.post_id);
  assert.equal((await restored.settings()).draw_last_post_id, next.content);
  assert.deepEqual(await restored.one('SELECT cycle FROM draw_history WHERE post_id=?', [next.content!]), { cycle: 4 });
});

test('level and member leaderboards use persisted XP with no mention pings', async t => {
  const { store, env, discord } = context(t);
  await store.run('INSERT INTO members VALUES (\'30\',500,?)', [NOW]);
  const rank = await handleInteraction(interaction('段位'), env, store, discord, NOW);
  assert.match(rank.content!, /沉著西格馬/);
  assert.match(rank.content!, /Lv5/);
  assert.match(rank.content!, /還差 250 XP/);
  assert.deepEqual(rank.allowed_mentions, { parse: [], replied_user: false });
  const leaders = await handleInteraction(interaction('群雄榜'), env, store, discord, NOW);
  assert.match(leaders.content!, /<@30>.*500 XP/);
});

test('management accepts content snippets and message links without exposing post IDs, and rejects ambiguous or foreign references', async t => {
  const {store,env,discord}=context(t);
  await seedPost(store,'one');
  await store.run("UPDATE posts SET message_id='123',channel_id='50' WHERE id='one'");
  const byText=await handleInteraction(interaction('關鍵字',{動作:'disable',貼文:'黑夜散步'},true),env,store,discord,NOW);
  assert.match(byText.content!,/停用/);
  assert.doesNotMatch(byText.content!,/one|https:|識別碼/);
  const foreign=await handleInteraction(interaction('撤選',{貼文:'https://discord.com/channels/999/50/123'},true),env,store,discord,NOW);
  assert.match(foreign.content!,/不是本伺服器/);
  await seedPost(store,'two');
  const ambiguous=await handleInteraction(interaction('撤選',{貼文:'黑夜散步'},true),env,store,discord,NOW);
  assert.match(ambiguous.content!,/多篇符合/);
  assert.equal((await store.one<{active:number}>("SELECT active FROM featured WHERE post_id='one'"))!.active,1);
  const removed=await handleInteraction(interaction('撤選',{貼文:'https://discord.com/channels/20/50/123'},true),env,store,discord,NOW);
  assert.match(removed.content!,/已撤選/);
  assert.equal((await store.one<{active:number}>("SELECT active FROM featured WHERE post_id='one'"))!.active,0);
  assert.equal((await store.one<{active:number}>("SELECT active FROM featured WHERE post_id='two'"))!.active,1);
});

test('chat enable establishes a fresh baseline but repeated enable preserves the cursor', async t => {
  const { store, env, discord } = context(t);
  const command = interaction('設定', { 動作: 'chat_enable', 頻道: '50' }, true);
  command.data!.resolved = { channels: { '50': { id: '50', type: 0, guild_id: '20' } } };
  await handleInteraction(command, env, store, discord, NOW);
  assert.deepEqual(await store.one('SELECT enabled,cursor FROM chat_channels WHERE channel_id=\'50\''), { enabled: 1, cursor: null });
  await store.run('UPDATE chat_channels SET cursor=\'100\'');
  await handleInteraction(command, env, store, discord, NOW);
  assert.equal((await store.one<{ cursor: string }>('SELECT cursor FROM chat_channels'))!.cursor, '100');
  await store.run('UPDATE chat_channels SET enabled=0');
  await handleInteraction(command, env, store, discord, NOW);
  assert.equal((await store.one<{ cursor: string | null }>('SELECT cursor FROM chat_channels'))!.cursor, null);
  command.data!.resolved!.channels!['50']!.type = 2;
  assert.match((await handleInteraction(command, env, store, discord, NOW)).content!, /一般文字或公告/);
});

test('quote collection toggle controls collection without changing secrets', async t => {
  const { store, env, discord } = context(t);
  await handleInteraction(interaction('設定', { 動作: 'source_on' }, true), env, store, discord, NOW);
  assert.equal((await store.settings()).quote_enabled, 'true');
  assert.equal((await store.settings()).quote_cutover_at,String(NOW));
  await handleInteraction(interaction('設定', { 動作: 'source_off' }, true), env, store, discord, NOW);
  assert.equal((await store.settings()).quote_enabled, 'false');
  await handleInteraction(interaction('設定', { 動作: 'source_on' }, true), env, store, discord, NOW+60_000);
  assert.equal((await store.settings()).quote_cutover_at,String(NOW),'reenabling never moves the historical XP baseline');
  await handleInteraction(interaction('設定', { 動作: 'source_off' }, true), env, store, discord, NOW+60_001);
  const status = await handleInteraction(interaction('狀態', {}, true), env, store, discord, NOW);
  assert.match(status.content!, /金句蒐集：關閉/);
  assert.doesNotMatch(status.content!, /secret-must-not-appear/);
});

test('private status reports quote library, candidate backlog and durable scan progress', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store, 'known-featured');
  await seedPost(store, 'known-unfeatured', false);
  await store.set('quote_enabled', 'true');
  await store.run("INSERT INTO chat_channels(channel_id) VALUES('50')");
  await store.run("INSERT INTO quote_scan_channels(channel_id,round,round_started_at,last_complete_at) VALUES('50',2,?,?)", [NOW - 60_000, NOW - 120_000]);
  await store.run("INSERT INTO quote_candidates(message_id,channel_id,original_at,discovered_at,observed_at,raw_count,fingerprint) VALUES('123','50',?,?,?,4,'[]')", [NOW, NOW, NOW]);
  const result = await handleInteraction(interaction('狀態', {}, true), env, store, discord, NOW);
  assert.equal(result.flags, 64);
  assert.match(result.content!, /金句蒐集：開啟 · 回掃最近 90 天/);
  assert.match(result.content!, /收藏 2 則 · 殿堂 1\/20 則/);
  assert.match(result.content!, /候選 1 則 · 待驗票 1 則/);
  assert.match(result.content!, /計票追蹤 2 則原文與副本 · 等待下一輪/);
  assert.match(result.content!, /還沒有已完成的計票輪次/);
  assert.match(result.content!, /<#50> 第 3 輪/);
  assert.ok(result.content!.length <= 2000);
});

test('private status counts only eligible copies in the current live round and reports its previous duration', async t => {
  const { store, env, discord } = context(t);
  const cycle=NOW-600_000;
  await seedPost(store,'done');
  await seedPost(store,'retry');
  await seedPost(store,'removed');
  await store.run("UPDATE posts SET status='excluded' WHERE id='removed'");
  await store.run(`INSERT INTO vote_runs(id,week,kind,status,created_at,completed_at) VALUES
    ('live:v2:previous','2026-09-21','live','complete',?,?),
    ('close:previous','2026-09-14','close','complete',?,?),
    ('live:v3:current','2026-09-21','live','pending',?,NULL)`,
    [cycle-2_000_000,cycle-200_000,cycle-100_000,cycle-50_000,cycle]);
  // This draw arrived after the live roster was frozen.
  await store.run("INSERT INTO post_messages VALUES('new-copy','done','50','draw',?)",[NOW]);
  await store.run("UPDATE live_vote_messages SET completed_cycle=?,votes=1 WHERE message_id='msg-done'",[cycle]);
  await store.run("UPDATE live_vote_messages SET last_error='Discord 503',first_failed_at=?,retry_at=? WHERE message_id='msg-retry'",[cycle,NOW+60_000]);
  const before=store.db.sqlite.prepare('SELECT total_changes() AS n').get()!.n;
  const result=await handleInteraction(interaction('狀態',{},true),env,new Store(store.db,32),discord,NOW);
  assert.match(result.content!,/計票追蹤 3 則原文與副本 · 本輪還有 1 則未查完 · 重試 1 則/);
  assert.match(result.content!,/上輪計票耗時約 30 分鐘/);
  assert.equal(result.flags,64);
  assert.equal(store.db.sqlite.prepare('SELECT total_changes() AS n').get()!.n,before);
});

test('chat limit is atomic, allows idempotent enable, and frees capacity after disable', async t => {
  const { store, env, discord } = context(t);
  for (let id = 100; id < 124; id++) await store.run('INSERT INTO chat_channels(channel_id,enabled,cursor) VALUES (?,1,\'900\')', [String(id)]);
  const request = (action: string, channel: string) => {
    const command = interaction('設定', { 動作: action, 頻道: channel }, true);
    command.data!.resolved = { channels: { [channel]: { type: 0 } } };
    return command;
  };
  assert.match((await handleInteraction(request('chat_enable', '200'), env, store, discord, NOW)).content!, /最多啟用 24/);
  assert.equal(await store.one('SELECT * FROM chat_channels WHERE channel_id=\'200\''), null);
  assert.match((await handleInteraction(request('chat_enable', '100'), env, store, discord, NOW)).content!, /已啟用/);
  assert.equal((await store.one<{ cursor: string }>('SELECT cursor FROM chat_channels WHERE channel_id=\'100\''))!.cursor, '900');
  await handleInteraction(request('chat_disable', '100'), env, store, discord, NOW);
  await handleInteraction(request('chat_enable', '200'), env, store, discord, NOW);
  assert.equal((await store.one<{ total: number }>('SELECT COUNT(*) AS total FROM chat_channels WHERE enabled=1'))!.total, 24);
});

test('manual submission accepts only enabled same-guild Discord messages and queues one canonical candidate', async t => {
  const { store, env, discord } = context(t);
  await store.run("INSERT INTO chat_channels(channel_id) VALUES('50')");
  const wrong = await handleInteraction(interaction('補文', { 連結: 'https://example.org/@someone/post/ABC' }, true), env, store, discord, NOW);
  assert.match(wrong.content!, /本伺服器的原訊息連結/);
  const foreign = await handleInteraction(interaction('補文', { 連結: 'https://discord.com/channels/999/50/123' }, true), env, store, discord, NOW);
  assert.match(foreign.content!, /本伺服器/);
  const disabled = await handleInteraction(interaction('補文', { 連結: 'https://discord.com/channels/20/51/123' }, true), env, store, discord, NOW);
  assert.match(disabled.content!, /頻道還沒啟用/);
  discord.getMessage = async () => ({ id: '123', channel_id: '50', author: { id: '30' }, content: '這個也能叫金句喔',
    timestamp: new Date(NOW - 200 * 86400000).toISOString(), edited_timestamp: null,
    reactions: [{ emoji: { id: null, name: '👍' }, count: 3 }] });
  const command = interaction('補文', { 連結: 'https://discord.com/channels/20/50/123' }, true);
  await handleInteraction(command, env, store, discord, NOW);
  await handleInteraction(command, env, store, discord, NOW);
  assert.deepEqual(await store.all('SELECT message_id,channel_id,manual,raw_count FROM quote_candidates'), [{ message_id: '123', channel_id: '50', manual: 1, raw_count: 3 }]);
  assert.equal((await store.all('SELECT * FROM posts')).length, 0);
  assert.equal((await store.all('SELECT * FROM outbox')).length, 0);
});

test('keyword overrides are normalized and removed words stay manually blocked', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store);
  await store.run("INSERT INTO keywords VALUES ('ABC','怕鬼','auto',0)");
  await handleInteraction(interaction('關鍵字', { 動作: 'remove', 貼文: 'ABC', 詞: '怕鬼' }, true), env, store, discord, NOW);
  assert.deepEqual(await store.one("SELECT origin,blocked FROM keywords WHERE word='怕鬼'"), { origin: 'manual', blocked: 1 });
  await handleInteraction(interaction('關鍵字', { 動作: 'add', 貼文: 'ABC', 詞: 'ＳＩＧＭＡ' }, true), env, store, discord, NOW);
  assert.equal((await store.one<{ word: string }>("SELECT word FROM keywords WHERE word='sigma'"))!.word, 'sigma');
  assert.match((await handleInteraction(interaction('關鍵字', { 動作: 'add', 貼文: 'ABC', 詞: 'hi' }, true), env, store, discord, NOW)).content!, /至少三個字母/);
  await handleInteraction(interaction('關鍵字', { 動作: 'disable', 貼文: 'ABC' }, true), env, store, discord, NOW);
  assert.equal((await store.one<{ bubble_enabled: number }>('SELECT bubble_enabled FROM featured'))!.bubble_enabled, 0);
});

test('withdrawal atomically excludes the post and cancels pending votes and derived messages', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store);
  await store.run("INSERT INTO vote_runs(id,week,kind,created_at) VALUES ('run','2026-09-21','live',?)", [NOW]);
  await store.run("INSERT INTO vote_tasks(run_id,post_id,message_id,updated_at) VALUES ('run','ABC','original',?),('run','ABC','draw-copy',?)", [NOW,NOW]);
  await store.enqueue('bubble:1', 'bubble', '50', { postId: 'ABC' }, NOW);
  await store.enqueue('roles:30', 'roles', null, { userId: '30' }, NOW);
  await handleInteraction(interaction('撤選', { 貼文: 'ABC' }, true), env, store, discord, NOW);
  assert.equal((await store.post('ABC'))!.status, 'excluded');
  assert.match((await store.post('ABC'))!.text, /怕鬼/);
  assert.deepEqual(await store.one('SELECT active,bubble_enabled FROM featured'), { active: 0, bubble_enabled: 0 });
  assert.deepEqual(await store.all('SELECT done,votes FROM vote_tasks'), [{ done: 1, votes: 0 },{ done: 1, votes: 0 }]);
  assert.equal((await store.one<{ status: string }>("SELECT status FROM outbox WHERE id='bubble:1'"))!.status, 'cancelled');
  assert.equal((await store.one<{ status: string }>("SELECT status FROM outbox WHERE id='roles:30'"))!.status, 'pending');
});

test('withdrawal clears already-counted candidates in pending runs but preserves completed history', async t => {
  const { store, env, discord } = context(t);
  await seedPost(store);
  for (const [id, status] of [['unfinished', 'pending'], ['historical', 'complete']]) {
    await store.run('INSERT INTO vote_runs(id,week,kind,status,created_at) VALUES (?,\'2026-09-21\',\'close\',?,?)', [id!, status!, NOW]);
    await store.run('INSERT INTO vote_tasks(run_id,post_id,message_id,done,votes,updated_at) VALUES (?,\'ABC\',\'original\',1,99,?)', [id!, NOW - 1000]);
  }
  await handleInteraction(interaction('撤選', { 貼文: 'ABC' }, true), env, store, discord, NOW);
  assert.deepEqual(await store.one("SELECT done,votes FROM vote_tasks WHERE run_id='unfinished'"), { done: 1, votes: 0 });
  assert.deepEqual(await store.one("SELECT done,votes FROM vote_tasks WHERE run_id='historical'"), { done: 1, votes: 99 });
});

async function seedRemovableImage(store: Store, images = true, guildId = '20') {
  const id = 'discord:200';
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,channel_id,delivered_at,week)
    VALUES (?,'30','這句跟兩張圖一起收',?,'quote',?,'posted','50',?,'2026-09-21')`, [id, `https://discord.com/channels/${guildId}/50/200`, NOW, NOW]);
  await store.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES (?,?,'50','200','30','成員',?,?,1,1)`, [id, guildId, NOW - 86400000, NOW]);
  if (images) await store.batch([
    ["INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES(?,'201','one.png','image/png',3,0)", [id]],
    ["INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES(?,'202','two.gif','image/gif',3,1)", [id]],
  ]);
  await store.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,'2026-09-21',2,?)", [id, NOW]);
  return id;
}

for (const source of ['source', 'image_draw', 'draw', 'outbox'] as const) test(`image withdrawal resolves a local ${source} message link and excludes the whole multi-image quote`, async t => {
  const { store, env, discord } = context(t); const id = await seedRemovableImage(store);
  const messageId = source === 'source' ? '200' : source === 'image_draw' ? '300' : source === 'draw' ? '301' : '302';
  if (source === 'outbox') await store.run(`INSERT INTO outbox(id,kind,channel_id,payload,status,created_at,next_at,message_id)
    VALUES('sent-copy','image_draw','50',?,'sent',?,?,?)`, [JSON.stringify({ postId: id }), NOW, NOW, messageId]);
  else if (source !== 'source') await store.run('INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES (?,?,\'50\',?,?)', [messageId, id, source, NOW]);
  const result = await handleInteraction(interaction('撤圖', { 連結: `https://discord.com/channels/20/50/${messageId}` }, true), env, store, discord, NOW);
  assert.equal(result.flags, 64); assert.equal(result.content, '這則撤下了，不會再抽。');
  assert.equal((await store.post(id))!.status, 'excluded');
  assert.deepEqual(await store.one('SELECT active,bubble_enabled FROM featured WHERE post_id=?', [id]), { active: 0, bubble_enabled: 0 });
  assert.equal((await store.all('SELECT * FROM quote_media WHERE post_id=?', [id])).length, 2, 'keep source metadata; both images leave pools through the post status');
  assert.equal((await store.all(DRAW_POOL_SELECT)).length, 0);
  assert.equal((await store.all('SELECT * FROM post_messages')).length, source === 'source' || source === 'outbox' ? 0 : 1, 'never delete existing Discord copy identities');
});

test('image withdrawal rejects plain text, foreign guilds, wrong channels and non-message references', async t => {
  const { store, env, discord } = context(t); const id = await seedRemovableImage(store, false);
  const text = await handleInteraction(interaction('撤圖', { 連結: 'https://discord.com/channels/20/50/200' }, true), env, store, discord, NOW);
  assert.equal(text.flags, 64); assert.match(text.content!, /沒有圖片|只有文字/);
  assert.equal((await store.post(id))!.status, 'posted');
  await store.run("INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES(?,'201','one.png','image/png',3,0)", [id]);
  for (const reference of ['discord:200', '這句跟兩張圖', 'https://discord.com/channels/999/50/200',
    'https://discord.com/channels/20/51/200', 'https://discord.com/channels/20/50/200?other=1', 'http://discord.com/channels/20/50/200']) {
    const result = await handleInteraction(interaction('撤圖', { 連結: reference }, true), env, store, discord, NOW);
    assert.equal(result.flags, 64); assert.notEqual(result.content, '這則撤下了，不會再抽。');
    assert.equal((await store.post(id))!.status, 'posted', reference);
  }
});

test('a local-looking image link cannot resolve a quote belonging to another guild', async t => {
  const { store, env, discord } = context(t); const id = await seedRemovableImage(store, true, '999');
  await store.run("INSERT INTO post_messages VALUES('300',?,'50','image_draw',?)", [id, NOW]);
  const result = await handleInteraction(interaction('撤圖', { 連結: 'https://discord.com/channels/20/50/300' }, true), env, store, discord, NOW);
  assert.equal(result.flags, 64); assert.notEqual(result.content, '這則撤下了，不會再抽。');
  assert.equal((await store.post(id))!.status, 'posted');
});

test('image withdrawal cancels all pending copies once, preserves XP and roles, and cannot be undone by rescanning', async t => {
  const { store, env, discord } = context(t); const id = await seedRemovableImage(store);
  await store.run("INSERT INTO chat_channels(channel_id) VALUES('50')");
  await store.run("INSERT INTO xp_events(id,user_id,kind,day,at,xp) VALUES('chat:old','30','chat','2026-09-23',?,5)", [NOW]);
  await store.run("INSERT INTO xp_events(id,user_id,kind,post_id,day,at,xp) VALUES('vote:30:discord:200','30','vote',?,'2026-09-23',?,0)", [id, NOW]);
  await store.run("INSERT INTO tier_roles VALUES(0,'role')");
  const preserved = {
    members: await store.all('SELECT * FROM members'), events: await store.all('SELECT * FROM xp_events'),
    roles: await store.all('SELECT * FROM tier_roles'), jobs: await store.all("SELECT * FROM outbox WHERE kind='roles'"),
  };
  for (const [index, status] of ['pending', 'uncertain', 'sending'].entries()) {
    await store.run(`INSERT INTO outbox(id,kind,channel_id,payload,status,created_at,next_at,revision)
      VALUES(?,'image_draw','50',?,?,?, ?,7)`, [`image-draw:${index}`, JSON.stringify({ postId: id }), status, NOW, NOW]);
  }
  await store.run("INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at) VALUES('drawing',?,'50',?)", [id, NOW]);
  await store.run("INSERT INTO vote_runs(id,week,kind,created_at) VALUES('image-votes','2026-09-21','live',?)", [NOW]);
  await store.run("INSERT INTO vote_tasks(run_id,post_id,message_id,done,votes,updated_at) VALUES('image-votes',?,'200',0,NULL,?)", [id, NOW - 1]);
  const request = interaction('撤圖', { 連結: 'https://discord.com/channels/20/50/200' }, true);
  assert.equal((await handleInteraction(request, env, store, discord, NOW)).content, '這則撤下了，不會再抽。');
  assert.deepEqual(await store.all("SELECT status,revision FROM outbox WHERE kind='image_draw' ORDER BY id"),
    [{ status: 'cancelled', revision: 8 }, { status: 'cancelled', revision: 8 }, { status: 'cancelled', revision: 8 }]);
  assert.deepEqual(await store.one("SELECT status FROM draw_responses WHERE interaction_id='drawing'"), { status: 'cancelled' });
  assert.deepEqual(await store.one("SELECT done,votes FROM vote_tasks WHERE run_id='image-votes'"), { done: 1, votes: 0 });
  const after = { post: await store.post(id), jobs: await store.all("SELECT * FROM outbox WHERE kind='image_draw' ORDER BY id"), vote: await store.one("SELECT * FROM vote_tasks WHERE run_id='image-votes'") };
  assert.equal((await handleInteraction(request, env, store, discord, NOW + 60_000)).content, '這則撤下了，不會再抽。');
  assert.deepEqual({ post: await store.post(id), jobs: await store.all("SELECT * FROM outbox WHERE kind='image_draw' ORDER BY id"), vote: await store.one("SELECT * FROM vote_tasks WHERE run_id='image-votes'") }, after);
  assert.deepEqual({ members: await store.all('SELECT * FROM members'), events: await store.all('SELECT * FROM xp_events'),
    roles: await store.all('SELECT * FROM tier_roles'), jobs: await store.all("SELECT * FROM outbox WHERE kind='roles'") }, preserved);
  const original = { id: '200', channel_id: '50', author: { id: '30' }, content: '這句跟兩張圖一起收', timestamp: new Date(NOW - 86400000).toISOString(), edited_timestamp: null,
    attachments: [{ id: '201', filename: 'one.png' }], reactions: [{ emoji: { id: null, name: '👍' }, count: 2 }] };
  assert.equal(await queueQuoteCandidate(store, original, NOW + 120_000), false);
  await scanQuotes(store, { async getMessages() { return [original]; } } as unknown as DiscordClient, { quote_enabled: 'true' }, NOW + 120_000, env.DISCORD_GUILD_ID);
  assert.equal((await store.all('SELECT * FROM quote_candidates')).length, 0);
  assert.equal((await store.post(id))!.status, 'excluded');
});

function roleClient() {
  const roles: DiscordRole[] = [
    { id: '20', name: '@everyone', position: 0, permissions: '0', managed: false },
    { id: '40', name: 'Bot', position: 10, permissions: String(1n << 28n), managed: true },
  ];
  let createCalls = 0;
  let failAt = -1;
  const discord = {
    getMe: async () => ({ id: '10' }),
    getMember: async () => ({ roles: ['40'] }),
    getRoles: async () => roles,
    createRole: async (_guild: string, name: string) => {
      createCalls++;
      if (createCalls === failAt) throw new Error('simulated API failure');
      const role = { id: String(100 + createCalls), name, position: 1, permissions: '0', managed: false };
      roles.push(role);
      return role;
    },
  } as unknown as DiscordClient;
  return { roles, discord, calls: () => createCalls, failOn: (call: number) => { failAt = call; } };
}

test('role initialization preserves each successful creation and resumes after failure', async t => {
  const { store, env } = context(t);
  const fake = roleClient();
  fake.failOn(3);
  await assert.rejects(handleInteraction(interaction('設定', { 動作: 'roles_create' }, true), env, store, fake.discord, NOW), /simulated/);
  assert.equal((await store.all('SELECT * FROM tier_roles')).length, 2);
  fake.failOn(-1);
  await handleInteraction(interaction('設定', { 動作: 'roles_create' }, true), env, store, fake.discord, NOW);
  assert.equal((await store.all('SELECT * FROM tier_roles')).length, 6);
  assert.equal(fake.calls(), 7); // Six creations and the single failed request.
  assert.equal(fake.roles.filter(role => SIGMA_TIERS.some(tier => tier.title === role.name)).length, 6);
  await handleInteraction(interaction('設定', { 動作: 'roles_create' }, true), env, store, fake.discord, NOW);
  assert.equal(fake.calls(), 7);
});

test('role binding rejects privileged roles and tracks replaced roles for reconciliation', async t => {
  const { store, env } = context(t);
  const fake = roleClient();
  fake.roles.push({ id: '51', name: 'Legacy tier', position: 1, permissions: '0', managed: false });
  fake.roles.push({ id: '52', name: 'New tier', position: 2, permissions: '0', managed: false });
  fake.roles.push({ id: '53', name: 'Administrator', position: 2, permissions: '8', managed: false });
  await store.run('INSERT INTO tier_roles VALUES (0,\'51\')');
  await store.run('INSERT INTO members VALUES (\'30\',5,?)', [NOW]);
  const rejected = await handleInteraction(interaction('設定', { 動作: 'role_bind', 段位: 1, 身分組: '53' }, true), env, store, fake.discord, NOW);
  assert.match(rejected.content!, /沒有額外權限/);
  await handleInteraction(interaction('設定', { 動作: 'role_bind', 段位: 1, 身分組: '52' }, true), env, store, fake.discord, NOW);
  assert.equal((await store.one<{ role_id: string }>('SELECT role_id FROM tier_roles'))!.role_id, '52');
  assert.deepEqual(JSON.parse((await store.settings()).retired_tier_roles!), ['51']);
  assert.equal((await store.one<{ kind: string }>("SELECT kind FROM outbox WHERE id='roles:30'"))!.kind, 'roles');
});

test('role setup uses snowflake order when Discord returns equal role positions', async t => {
  const { store, env } = context(t);
  const fake = roleClient();
  fake.roles.find(role => role.id === '40')!.position = 1;
  fake.roles.push({ id: '51', name: 'Newer tier below bot', position: 1, permissions: '0', managed: false });
  fake.roles.push({ id: '30', name: 'Older role above bot', position: 1, permissions: '0', managed: false });
  await handleInteraction(interaction('設定', { 動作: 'role_bind', 段位: 1, 身分組: '51' }, true), env, store, fake.discord, NOW);
  assert.equal((await store.one<{ role_id: string }>('SELECT role_id FROM tier_roles'))?.role_id, '51');
  const rejected = await handleInteraction(interaction('設定', { 動作: 'role_bind', 段位: 1, 身分組: '30' }, true), env, store, fake.discord, NOW);
  assert.match(rejected.content!, /放在我的身分組下方/);
  assert.equal((await store.one<{ role_id: string }>('SELECT role_id FROM tier_roles'))?.role_id, '51');
  await handleInteraction(interaction('設定', { 動作: 'roles_create' }, true), env, store, fake.discord, NOW);
  assert.equal((await store.all('SELECT * FROM tier_roles')).length, 6);
  const calls = fake.calls();
  await handleInteraction(interaction('設定', { 動作: 'roles_create' }, true), env, store, fake.discord, NOW);
  assert.equal(fake.calls(), calls, 'already-bound equal-position roles remain valid on retry');
});

test('importing setup scripts does not register commands or make network requests', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('unexpected network'); }) as typeof fetch;
  try {
    await import('../scripts/register-commands.ts');
    await import('../scripts/preflight.ts');
    assert.equal(calls, 0);
  } finally { globalThis.fetch = original; }
});

test('all-keyword list omits the post argument, deduplicates words and clearly marks disabled words', async t => {
  const {store,env,discord}=context(t);
  for(const id of ['one','two','withdrawn','excluded']) await seedPost(store,id);
  await store.run("UPDATE featured SET bubble_enabled=0 WHERE post_id='two'");
  await store.run("UPDATE featured SET active=0 WHERE post_id='withdrawn'");
  await store.run("UPDATE posts SET status='excluded' WHERE id='excluded'");
  await store.run("INSERT INTO keywords VALUES ('one','怕鬼','auto',0),('one','封鎖詞','manual',1),('two','怕鬼','manual',0),('two','停用詞','auto',0),('withdrawn','撤選詞','auto',0),('excluded','排除詞','auto',0)");
  const result=await handleInteraction(interaction('關鍵字',{動作:'list'},true),env,store,discord,NOW);
  assert.equal(result.flags,64);assert.equal(result.content!.split('怕鬼').length-1,1);
  assert.match(result.content!,/🚫 封鎖詞/);assert.match(result.content!,/🚫 停用詞/);assert.doesNotMatch(result.content!,/🚫 怕鬼|撤選詞|排除詞/);
  const single=await handleInteraction(interaction('關鍵字',{動作:'list',貼文:'one'},true),env,store,discord,NOW);
  assert.match(single.content!,/怕鬼/);assert.doesNotMatch(single.content!,/停用詞/);
});

test('all-keyword pagination covers every word without truncation and rejects invalid pages',async t=>{
  const {store,env,discord}=context(t);await seedPost(store);
  const words=Array.from({length:43},(_,i)=>`${String(i).padStart(2,'0')}${'𐞀'.repeat(38)}`);
  for(const word of words)await store.run("INSERT INTO keywords VALUES ('ABC',?,'manual',1)",[word]);
  const pages=[];
  for(let page=1;page<=3;page++){
    const result=await handleInteraction(interaction('關鍵字',{動作:'list',頁數:page},true),env,store,discord,NOW);
    assert.ok(result.content!.length<2000);assert.match(result.content!,new RegExp(`第 ${page}/3 頁`));pages.push(result.content!);
  }
  for(const word of words)assert.equal(pages.join('\n').split(word).length-1,1);
  assert.match((await handleInteraction(interaction('關鍵字',{動作:'list',頁數:4},true),env,store,discord,NOW)).content!,/只有 3 頁/);
  assert.match((await handleInteraction(interaction('關鍵字',{動作:'list',頁數:0},true),env,store,discord,NOW)).content!,/頁數必須/);
});

test('empty global keyword list is readable while every keyword mutation still requires a post',async t=>{
  const {store,env,discord}=context(t);
  assert.match((await handleInteraction(interaction('關鍵字',{動作:'list'},true),env,store,discord,NOW)).content!,/還沒設關鍵字/);
  await seedPost(store);await store.run("INSERT INTO keywords VALUES ('ABC','怕鬼','auto',0)");
  for(const action of ['add','remove','disable','enable'])assert.match((await handleInteraction(interaction('關鍵字',{動作:action,詞:'怕鬼'},true),env,store,discord,NOW)).content!,/貼一段內容/);
  assert.deepEqual(await store.one('SELECT word,blocked FROM keywords'),{word:'怕鬼',blocked:0});
  assert.equal((await store.one<{bubble_enabled:number}>('SELECT bubble_enabled FROM featured'))!.bubble_enabled,1);
});
