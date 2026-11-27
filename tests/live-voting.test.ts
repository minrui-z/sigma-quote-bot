import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { recordDrawResponse, type DrawResponse } from '../src/draw-responses.ts';
import { weekKey } from '../src/domain/time.ts';
import { runTask } from '../src/tasks.ts';
import type { Env } from '../src/types.ts';
import type { DiscordUser } from '../src/discord/client.ts';
import { createTestStore } from './helpers/d1.ts';

const START = Date.parse('2026-11-24T02:00:00Z');
const POST = 'discord:100';
const MINUTE = 60_000;

interface Reactions { normal: DiscordUser[]; burst?: DiscordUser[] }
interface DiscordRead { message: string; emoji: string | null; type: string | null; after: string | null }

async function setup(t: TestContext) {
  const db = createTestStore();
  t.after(() => db.db.close());
  const env: Env = {
    DB: db.db, DISCORD_BOT_TOKEN: 'test', DISCORD_APPLICATION_ID: '10', DISCORD_GUILD_ID: '20',
    DISCORD_PUBLIC_KEY: '', TASKS: { async run() {} },
  };
  const reactions: Record<string, Record<string, Reactions>> = { '100': {} };
  const reads: DiscordRead[] = [];
  const fault: { before?: (read: DiscordRead) => Promise<Response | undefined> } = {};
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    const match = url.pathname.match(/^\/api\/v10\/channels\/50\/messages\/(\d+)(?:\/reactions\/(.+))?$/u);
    assert.ok(match, url.pathname);
    const [, message, encoded] = match;
    const read = {
      message: message!, emoji: encoded ? decodeURIComponent(encoded) : null,
      after: url.searchParams.get('after'), type: url.searchParams.get('type'),
    };
    reads.push(read);
    const failed = await fault.before?.(read);
    if (failed) return failed;
    const byEmoji = reactions[read.message];
    if (!byEmoji) return Response.json({ code: 10008 }, { status: 404 });
    if (read.emoji === null) return Response.json({
      id: read.message, channel_id: '50', author: { id: '30' }, content: '金句', timestamp: new Date(START).toISOString(),
      reactions: Object.entries(byEmoji).map(([name, users]) => ({
        emoji: { id: null, name }, count: users.normal.length + (users.burst?.length ?? 0),
        count_details: { normal: users.normal.length, burst: users.burst?.length ?? 0 },
      })),
    });
    assert.equal(url.searchParams.get('limit'), '100');
    const emoji = byEmoji[read.emoji]!;
    const users = (read.type === '1' ? emoji.burst : emoji.normal) ?? [];
    const start = read.after ? users.findIndex(user => user.id === read.after) + 1 : 0;
    if (read.after) assert.ok(start > 0, 'the next page must use the last observed Discord ID');
    return Response.json(users.slice(start, start + 100));
  };
  await db.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status,delivered_at,week)
    VALUES (?,'30','金句','https://discord.com/channels/20/50/100','quote',?,'posted',?,?)`, [POST, START, START, weekKey(START)]);
  await db.run(`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete)
    VALUES (?,'20','50','100','30','member',?,?,0,1)`, [POST, START, START]);
  await db.run("INSERT INTO post_messages VALUES ('100',?,'50','source',?)", [POST, START]);
  let nextTick = START;
  async function tick() {
    await runTask('votes', env, nextTick);
    nextTick += MINUTE;
  }
  async function until(predicate: () => Promise<boolean> | boolean, description: string) {
    for (let i = 0; i < 20; i++) {
      await tick();
      if (await predicate()) return;
    }
    assert.fail(description);
  }
  const votes = async () => (await db.one<{ votes: number }>('SELECT votes FROM scores WHERE post_id=?', [POST]))?.votes;
  async function drawCopy(id: string) {
    const event = 'draw-' + id;
    await db.run('INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at) VALUES (?,?,?,?)', [event, POST, '50', nextTick]);
    const intent = await db.one<DrawResponse>('SELECT * FROM draw_responses WHERE interaction_id=?', [event]);
    await recordDrawResponse(db, intent!, {
      id, channel_id: '50', author: { id: env.DISCORD_APPLICATION_ID, bot: true }, content: '金句', timestamp: new Date(nextTick).toISOString(), edited_timestamp: null,
    });
    reactions[id] = {};
  }
  return { db, env, tick, until, votes, drawCopy, reactions, reads, fault };
}

test('scheduled live polling reuses copy rows and counts late reactions, replacements and removals on delivered draws', async t => {
  const { db, until, votes, drawCopy, reactions } = await setup(t);
  const a = { id: '1010' };
  const b = { id: '1011' };
  const c = { id: '1012' };
  reactions['100'] = { '⭐': { normal: [a] } };
  await until(async () => await votes() === 1, 'original should publish');
  // A command delivers a new Discord message after live polling has already started.
  await drawCopy('200');
  reactions['200'] = { '🔥': { normal: [a, b, { id: '1013', bot: true }], burst: [a] }, '⭐': { normal: [a] } };
  await until(async () => await votes() === 4, 'all eligible copy reactions should publish');
  assert.deepEqual(await db.all('SELECT user_id,xp FROM members ORDER BY user_id'), [{ user_id: a.id, xp: 10 }, { user_id: b.id, xp: 10 }]);

  // Count stays the same, but a new voter replaces another on the copy.
  reactions['200']!['🔥']!.normal = [a, c, { id: '1013', bot: true }];
  await until(async () => !!await db.one('SELECT user_id FROM members WHERE user_id=? AND xp=10', [c.id]), 'same-count replacement should earn XP');
  assert.equal(await votes(), 4);
  db.db.sqlite.exec(`CREATE TEMP TABLE live_copy_churn(op TEXT, message_id TEXT);
    CREATE TEMP TRIGGER watch_live_copy_insert AFTER INSERT ON live_vote_messages
    BEGIN INSERT INTO live_copy_churn VALUES ('insert',NEW.message_id); END;
    CREATE TEMP TRIGGER watch_live_copy_delete AFTER DELETE ON live_vote_messages
    BEGIN INSERT INTO live_copy_churn VALUES ('delete',OLD.message_id); END;`);
  reactions['200'] = {};
  await until(async () => await votes() === 1, 'removing all copy reactions must reduce the source total');
  reactions['200'] = { '🔥': { normal: [b] } };
  await until(async () => await votes() === 2, 'reacting again on an old draw must count');
  delete reactions['200'];
  await until(async () => await votes() === 1, 'confirmed deleted draws must count zero');
  assert.deepEqual(await db.all('SELECT message_id FROM post_messages ORDER BY message_id'), [{ message_id: '100' }, { message_id: '200' }]);
  assert.deepEqual(await db.all('SELECT * FROM live_copy_churn'), []);
  assert.deepEqual(await db.all('SELECT user_id,xp FROM xp_events ORDER BY user_id'), [a, b, c].map(user => ({ user_id: user.id, xp: 10 })));
  assert.equal(await db.one("SELECT 1 FROM vote_tasks t JOIN vote_runs r ON r.id=t.run_id WHERE r.kind='live'"), null);
});

test('a failed final reaction page is resumed across scheduled invocations without publishing a partial tally or XP', async t => {
  const { db, until, votes, reactions, reads, fault } = await setup(t);
  const people = Array.from({ length: 201 }, (_, index) => ({ id: String(1000 + index) }));
  reactions['100'] = { '🔥': { normal: people } };
  await db.run('INSERT INTO scores(post_id,votes,synced_at) VALUES (?,7,?)', [POST, START - MINUTE]);
  let failures = 0;
  fault.before = async read => {
    if (read.after !== people[199]!.id) return undefined;
    failures++;
    return Response.json({}, { status: 503 });
  };
  await until(() => failures > 0, 'the final page must be fetched across invocations');
  assert.equal(await votes(), 7);
  assert.equal(await db.one('SELECT user_id FROM xp_events'), null);
  fault.before = undefined;
  await until(async () => await votes() === people.length, 'the interrupted page must resume');
  assert.equal(reads.filter(read => read.emoji !== null && read.after === null).length, 1);
  assert.equal(reads.filter(read => read.after === people[99]!.id).length, 1);
  assert.equal(reads.filter(read => read.after === people[199]!.id).length, 2);
  assert.deepEqual(await db.one('SELECT COUNT(*) n,SUM(xp) total FROM xp_events'), { n: 201, total: 2010 });
});

test('withdrawing a source while a draw reaction page is in flight cannot award XP or publish its score', async t => {
  const { db, tick, until, votes, drawCopy, reactions, fault } = await setup(t);
  await drawCopy('200');
  reactions['200'] = { '🔥': { normal: [{ id: '777' }] } };
  await db.run('INSERT INTO scores VALUES (?,8,?)', [POST, START - MINUTE]);
  let withdrew = false;
  fault.before = async read => {
    if (read.message === '200' && read.emoji !== null && !withdrew) {
      await db.run("UPDATE posts SET status='excluded' WHERE id=?", [POST]);
      withdrew = true;
    }
    return undefined;
  };
  await until(() => withdrew, 'must test an outstanding request, not a previously withdrawn copy');
  await tick();
  assert.equal(await votes(), 8);
  assert.equal(await db.one("SELECT user_id FROM xp_events WHERE user_id='777'"), null);
  assert.equal(await db.one('SELECT post_id FROM featured'), null);
});

test('an inaccessible source keeps its previous score while other quotes continue to discover fresh votes', async t => {
  const { db, until, votes, reactions, fault } = await setup(t);
  await db.batch([
    [`INSERT INTO posts(id,author,text,url,kind,first_seen,status,delivered_at,week)
      VALUES ('discord:201','30','獨立金句','https://discord.com/channels/20/50/201','quote',?,'posted',?,?)`, [START,START,weekKey(START)]],
    ["INSERT INTO post_messages VALUES ('201','discord:201','50','source',?)", [START]],
    ['INSERT INTO scores VALUES (?,5,?)',[POST,START-MINUTE]],
  ]);
  reactions['201'] = { '⭐': { normal: [{ id:'801' }] } };
  fault.before = async read => read.message === '100'
    ? Response.json({ code:50001 }, { status:403 }) : undefined;
  async function otherVotes() {
    return (await db.one<{votes:number}>("SELECT votes FROM scores WHERE post_id='discord:201'"))?.votes;
  }
  await until(async () => await otherVotes() === 1, 'the other quote should publish its first score');
  reactions['201']!['⭐']!.normal.push({ id:'802' });
  await until(async () => await otherVotes() === 2, 'the other quote must be able to run a later scan');
  assert.equal(await votes(), 5, 'missing access is not confirmed deletion');
  fault.before = undefined;
  await until(async () => await votes() === 0, 'recovering access should release the stale score');
});

test('an expired worker resuming after a newer successful scan cannot publish or grant stale XP', async t => {
  const { db, env, reactions, votes, fault } = await setup(t);
  let onBlocked!: () => void;
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { onBlocked = resolve; });
  const released = new Promise<void>(resolve => { unblock = resolve; });
  reactions['100'] = { '⭐': { normal:[{id:'902'}] } };
  let blockFirst = true;
  fault.before = async read => {
    if (!read.emoji || !blockFirst) return undefined;
    blockFirst = false;
    onBlocked();
    await released;
    return Response.json([{id:'901'},{id:'903'}]);
  };
  const stale = runTask('votes',env,START);
  try {
    await blocked;
    await runTask('votes',env,START + 2*MINUTE); // the first scheduled lease has expired
    assert.equal(await votes(),1);
  } finally {
    unblock();
    await stale;
  }
  assert.equal(await votes(),1);
  assert.deepEqual(await db.all('SELECT user_id,xp FROM xp_events'), [{user_id:'902',xp:10}]);
});
