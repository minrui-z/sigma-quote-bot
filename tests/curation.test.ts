import test from 'node:test';
import assert from 'node:assert/strict';
import { curate } from '../src/curation.ts';
import { extractKeywords, keywordFrequencies, scoreKeywordFrequencies } from '../src/domain/keywords.ts';
import { Store } from '../src/store.ts';
import { runTask } from '../src/tasks.ts';
import type { Env } from '../src/types.ts';
import { createTestStore } from './helpers/d1.ts';

const NOW = Date.parse('2026-09-21T01:00:00Z');
const DOCUMENTS = [
  '深夜健身需要勇氣，怕鬼的人也能勇敢健身。',
  '深夜健身需要毅力，晨跑也需要毅力。',
  'ghost stories terrify brave runners',
  '今天真的可以這樣。',
];
// Captured from the original whole-corpus extraction before caching was introduced.
const LEGACY_KEYWORDS = [
  ['健身', '也能勇敢', '勇敢健身', '需要勇氣', '人也能'],
  ['需要毅力', '毅力', '需要', '晨跑', '健身需要'],
  ['brave runners', 'ghost stories', 'stories terrify', 'terrify brave', 'runners'],
  [],
];

async function feature(s: Store, id: string, text: string, active = 1): Promise<void> {
  await s.run(`INSERT INTO posts(id,author,text,url,kind,first_seen)
    VALUES (?,'example_author',?,?,'post',?)`, [id, text, `https://example.org/@example_author/post/${id}`, NOW]);
  await s.run(`INSERT INTO featured(post_id,week,votes,selected_at,active)
    VALUES (?,'2026-09-14',5,?,?)`, [id, NOW, active]);
}

async function tick(s: Store, now = NOW, settings: Record<string, string> = {}): Promise<void> {
  const run = new Store(s.db, 44);
  await curate(run, settings, now);
  assert.ok(run.queries <= 44);
}

test('cached candidate frequencies reproduce the original TF-IDF rankings', () => {
  const terms = DOCUMENTS.map(keywordFrequencies);
  for (let index = 0; index < DOCUMENTS.length; index++) {
    const documentFrequencies = new Map([...terms[index].keys()].map((word) => [word,
      terms.reduce((count, document) => count + Number(document.has(word)), 0)]));
    assert.deepEqual(scoreKeywordFrequencies(terms[index], DOCUMENTS.length, documentFrequencies), LEGACY_KEYWORDS[index]);
    assert.deepEqual(extractKeywords(DOCUMENTS[index], DOCUMENTS), LEGACY_KEYWORDS[index]);
  }
});

test('all tied documents are indexed before scoring, including documents with no candidates', async (t) => {
  const s = createTestStore(); t.after(() => s.db.close());
  for (let index = 0; index < DOCUMENTS.length; index++) await feature(s, String(index), DOCUMENTS[index]);
  for (let run = 0; run < 3; run++) {
    await tick(s, NOW + run);
    assert.equal(await s.one('SELECT * FROM keywords'), null);
    assert.equal((await s.one<{ n: number }>('SELECT COUNT(*) AS n FROM featured WHERE keywords_indexed=1'))?.n, run + 1);
  }
  for (let run = 3; run < 7; run++) await tick(s, NOW + run);
  assert.equal((await s.one<{ n: number }>('SELECT COUNT(*) AS n FROM featured WHERE keywords_ready=1'))?.n, 4);
  for (let index = 0; index < DOCUMENTS.length; index++) {
    const rows = await s.all<{ word: string }>('SELECT word FROM keywords WHERE post_id=? ORDER BY word', [String(index)]);
    assert.deepEqual(rows.map((row) => row.word), [...LEGACY_KEYWORDS[index]].sort());
  }
  // A readied archive should not insert or update its cached terms on subsequent invocations.
  s.db.sqlite.exec("CREATE TRIGGER no_term_rewrite BEFORE INSERT ON keyword_terms BEGIN SELECT RAISE(ABORT,'unexpected reindex'); END;");
  await tick(s, NOW + 10);
});

test('D1 corpus frequencies match legacy ranking and exclude withdrawn documents without deleting caches', async (t) => {
  const s = createTestStore(); t.after(() => s.db.close());
  for (let index = 0; index < DOCUMENTS.length; index++) await feature(s, String(index), DOCUMENTS[index]);
  // Index the target first, then withdraw a cached historical document before scoring.
  await tick(s); await tick(s, NOW + 1);
  assert.ok(await s.one("SELECT * FROM keyword_terms WHERE post_id='1' LIMIT 1"));
  await s.run("UPDATE featured SET active=0 WHERE post_id='1'");
  await tick(s, NOW + 2); await tick(s, NOW + 3);
  const rows = await s.all<{ word: string }>("SELECT word FROM keywords WHERE post_id='0' ORDER BY word");
  const expected = ['健身', '也能勇敢', '健身需要', '勇敢健身', '深夜健身'];
  assert.deepEqual(rows.map((row) => row.word), [...expected].sort());
  assert.equal(await s.one("SELECT * FROM keywords WHERE post_id='1'"), null);
  assert.ok(await s.one("SELECT * FROM keyword_terms WHERE post_id='1' LIMIT 1"));
});

test('automatic generation preserves blocked terms and manual aliases across retries', async (t) => {
  const s = createTestStore(); t.after(() => s.db.close());
  await feature(s, 'one', DOCUMENTS[0]);
  const blocked = extractKeywords(DOCUMENTS[0])[0];
  await s.run("INSERT INTO keywords VALUES (?,?, 'auto',1)", ['one', blocked]);
  await s.run("INSERT INTO keywords VALUES ('one','專屬別名','manual',0)");
  await tick(s); await tick(s, NOW + 1);
  assert.deepEqual(await s.one('SELECT origin,blocked FROM keywords WHERE post_id=? AND word=?', ['one', blocked]), { origin: 'auto', blocked: 1 });
  assert.deepEqual(await s.one("SELECT origin,blocked FROM keywords WHERE post_id='one' AND word='專屬別名'"), { origin: 'manual', blocked: 0 });
  assert.deepEqual(await s.one("SELECT keywords_indexed,keywords_ready FROM featured WHERE post_id='one'"), { keywords_indexed: 1, keywords_ready: 1 });
});

test('weekly notifications drain indexed pending rows in bounded batches and never requeue settled history', async (t) => {
  const s = createTestStore(); t.after(() => s.db.close());
  for (let index = 0; index < 20; index++) await feature(s, String(index).padStart(2, '0'), `健身篇章${index}`);
  await feature(s, 'revoked', '撤選文章', 0);
  await s.run('INSERT INTO weekly_winners(week,post_id,votes,selected_at) SELECT week,post_id,votes,selected_at FROM featured');
  await feature(s, 'liked-only', '有票精選但不是週冠軍');
  const settings = { featured_channel: 'featured' };
  await tick(s, NOW, settings);
  assert.equal((await s.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='weekly'"))?.n, 16);
  assert.equal((await s.one<{ n: number }>('SELECT COUNT(*) AS n FROM weekly_winners WHERE notification_queued=1'))?.n, 16);
  await tick(s, NOW + 1, settings);
  assert.equal((await s.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='weekly'"))?.n, 20);
  assert.equal((await s.one<{ n: number }>('SELECT COUNT(*) AS n FROM weekly_winners WHERE notification_queued=1'))?.n, 20);
  await s.run("UPDATE outbox SET status='sent' WHERE kind='weekly'");
  await tick(s, NOW + 2, settings);
  assert.equal((await s.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='weekly' AND status='sent'"))?.n, 20);
  assert.equal(await s.one("SELECT * FROM outbox WHERE id='weekly:2026-09-14:revoked'"), null);
  assert.equal(await s.one("SELECT * FROM outbox WHERE id='weekly:2026-09-14:liked-only'"), null);
  const queryPlan = await s.all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT post_id FROM weekly_winners
    WHERE notification_queued=0 ORDER BY selected_at,post_id LIMIT 16`);
  assert.ok(queryPlan.some((row) => row.detail.includes('weekly_winners_pending')),
    queryPlan.map((row) => row.detail).join('\n'));
});

test('weekly queue flag rolls back with failed enqueue and succeeds on a fresh invocation', async (t) => {
  const s = createTestStore(); t.after(() => s.db.close());
  await feature(s, 'one', DOCUMENTS[0]);
  await s.run('INSERT INTO weekly_winners(week,post_id,votes,selected_at) SELECT week,post_id,votes,selected_at FROM featured');
  s.db.sqlite.exec("CREATE TRIGGER reject_notification_flag BEFORE UPDATE OF notification_queued ON weekly_winners WHEN NEW.notification_queued=1 BEGIN SELECT RAISE(ABORT,'simulated interruption'); END;");
  await assert.rejects(tick(s, NOW, { featured_channel: 'featured' }), /simulated interruption/);
  assert.equal(await s.one("SELECT * FROM outbox WHERE kind='weekly'"), null);
  assert.deepEqual(await s.one("SELECT notification_queued FROM weekly_winners WHERE post_id='one'"), { notification_queued: 0 });
  s.db.sqlite.exec('DROP TRIGGER reject_notification_flag');
  await tick(s, NOW + 1, { featured_channel: 'featured' });
  assert.deepEqual(await s.one("SELECT notification_queued FROM weekly_winners WHERE post_id='one'"), { notification_queued: 1 });
  assert.equal((await s.one<{ n: number }>("SELECT COUNT(*) AS n FROM outbox WHERE kind='weekly'"))?.n, 1);
});

test('weekly winners use the normal posting channel when no dedicated featured channel is set', async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 await feature(s,'winner',DOCUMENTS[0]);
 await feature(s,'liked',DOCUMENTS[1]);
 await s.run("INSERT INTO weekly_winners(week,post_id,votes,selected_at) SELECT week,post_id,votes,selected_at FROM featured WHERE post_id='winner'");
 await tick(s,NOW,{post_channel:'general'});
 assert.deepEqual(await s.all("SELECT channel_id,json_extract(payload,'$.postId') AS post FROM outbox WHERE kind='weekly'"),[{channel_id:'general',post:'winner'}]);
});

function scheduledCuration(s:Store,now:number) {
 const env:Env={DB:s.db,DISCORD_BOT_TOKEN:'test',DISCORD_GUILD_ID:'1',DISCORD_APPLICATION_ID:'2',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}};
 return runTask('curate',env,now);
}

test('idle scheduled curation performs only indexed admission and makes no writes',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 await s.run("INSERT INTO locks VALUES ('task:curate','',0)");
 await s.set('featured_channel','hall');
 await feature(s,'revoked','撤選',0);
 await s.run("INSERT INTO weekly_winners(week,post_id,votes,selected_at) SELECT week,post_id,votes,selected_at FROM featured");
 const prepare=s.db.prepare.bind(s.db);
 const calls:string[]=[];
 s.db.prepare=sql=>{calls.push(sql);return prepare(sql);};
 const changes=()=>s.db.sqlite.prepare('SELECT total_changes() n').get()!.n;
 const before=changes();
 await scheduledCuration(s,NOW);
 await scheduledCuration(s,Date.parse('2026-09-21T12:00:00Z')); // empty hall at 20:00
 assert.equal(changes(),before);
 assert.equal(calls.length,2);
 const plan=s.db.sqlite.prepare('EXPLAIN QUERY PLAN '+calls[0]).all().map(row=>row.detail).join('\n');
 for(const index of ['featured_unindexed','featured_keywords_pending','weekly_winners_pending'])assert.ok(plan.includes(index),plan);
});

test('scheduled curation wakes for both stages of tied keywords and newly deliverable weekly winners',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 await feature(s,'a',DOCUMENTS[0]);
 await feature(s,'b',DOCUMENTS[1]);
 await s.run('INSERT INTO weekly_winners(week,post_id,votes,selected_at) SELECT week,post_id,votes,selected_at FROM featured');
 await scheduledCuration(s,NOW);
 assert.equal(await s.one('SELECT post_id FROM keywords LIMIT 1'),null);
 await scheduledCuration(s,NOW+60_000);
 await scheduledCuration(s,NOW+120_000);
 assert.equal((await s.one<{n:number}>('SELECT count(*) n FROM featured WHERE keywords_ready=1'))?.n,2);
 const changes=()=>s.db.sqlite.prepare('SELECT total_changes() n').get()!.n;
 const before=changes();
 await scheduledCuration(s,NOW+180_000);
 assert.equal(changes(),before,'weekly announcements with no channel must stay dormant');
 await s.run("UPDATE featured SET active=0,retired=1 WHERE post_id='a'");
 await s.set('post_channel','general');
 await scheduledCuration(s,NOW+240_000);
 assert.deepEqual(await s.all("SELECT channel_id FROM outbox WHERE kind='weekly'"),[{channel_id:'general'},{channel_id:'general'}]);
});

test('daily curation wakes once a channel and active hall are available during the same Taiwan evening',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 const evening=Date.parse('2026-09-21T12:00:00Z');
 const changes=()=>s.db.sqlite.prepare('SELECT total_changes() n').get()!.n;
 async function idle(time:number) {
  const before=changes();await scheduledCuration(s,time);assert.equal(changes(),before);
 }
 await feature(s,'a','測試文字');
 await s.run("UPDATE featured SET keywords_indexed=1,keywords_ready=1 WHERE post_id='a'");
 await s.set('post_channel','general');
 await idle(evening); // weekly fallback is not a configured archaeology channel
 await s.set('featured_channel','hall');
 await idle(evening-1);
 await s.set('archaeology_enabled','false');
 await idle(evening);
 await s.run("UPDATE featured SET active=0 WHERE post_id='a'");
 await s.set('archaeology_enabled','true');
 await idle(evening);
 await s.run("UPDATE featured SET active=1 WHERE post_id='a'");
 await scheduledCuration(s,evening+60_000);
 assert.deepEqual(await s.all("SELECT id,channel_id FROM outbox WHERE kind='daily'"),[{id:'daily:2026-09-21',channel_id:'hall'}]);
 await idle(evening+120_000);
 await idle(evening+4*3600_000); // next local day, 00:00
});
