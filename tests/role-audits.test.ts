import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DiscordError, type DiscordClient } from '../src/discord/client.ts';
import { queueRoleAudits, ROLE_AUDIT_INTERVAL_MS } from '../src/discord/roles.ts';
import { SIGMA_TIERS, xpThreshold } from '../src/domain/xp.ts';
import { dispatch } from '../src/outbox.ts';
import { Store } from '../src/store.ts';
import type { Env } from '../src/types.ts';
import { createTestDb, createTestStore } from './helpers/d1.ts';

const award = (s: Store, id: string, user: string, xp: number, at: number) =>
  s.run("INSERT OR IGNORE INTO xp_events(id,user_id,kind,day,at,xp) VALUES(?,?,'chat','day',?,?)", [id,user,at,xp]);

test('role migration keeps XP, pending retries and revisions, and schedules legacy members with no job', async t => {
  const db = createTestDb(23);
  t.after(() => db.close());
  const s = new Store(db);
  await award(s,'a','member',5,100);
  await s.run("UPDATE outbox SET next_at=999,attempts=3,error='permission',revision=4 WHERE id='roles:member'");
  await s.run("INSERT INTO members VALUES ('legacy',750,20),('zero',0,30)");
  const before = await s.one("SELECT * FROM outbox WHERE id='roles:member'");
  const balances = await s.all('SELECT * FROM members ORDER BY user_id');
  db.sqlite.exec(readFileSync(new URL('../migrations/0024_role_sync.sql',import.meta.url),'utf8'));
  await queueRoleAudits(s,100);
  assert.deepEqual(await s.one("SELECT * FROM outbox WHERE id='roles:member'"),before);
  assert.deepEqual(await s.all('SELECT * FROM members ORDER BY user_id'),balances);
  assert.deepEqual(await s.one("SELECT kind,status FROM outbox WHERE id='roles:legacy'"),{kind:'roles',status:'pending'});
  assert.equal(await s.one("SELECT id FROM outbox WHERE id='roles:zero'"),null);
});

test('native D1 queues first XP and each actual tier crossing, including multi-tier jumps', async t => {
  const fixture = createTestStore();
  t.after(() => fixture.db.close());
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  const mf = new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response();}}',
    compatibilityDate:'2026-09-21',cf:false,d1Databases:['DB']}));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = await fixture.all<{sql:string}>(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL
    AND (name IN ('members','xp_events','outbox','xp_update','role_audits_due')) ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END`);
  await db.batch(schema.map(row => db.prepare(row.sql)));
  const s = new Store(db as unknown as D1Database,200);
  const job = () => s.one<{revision:number}>("SELECT revision FROM outbox WHERE id='roles:member'");
  let xp = 0, revision = 0;
  const steps = [1,...SIGMA_TIERS.slice(1).map(tier => xpThreshold(tier.minLevel))];
  for (const threshold of steps) {
    const before = threshold - 1 - xp;
    await award(s,'before:'+threshold,'member',before,100);
    assert.equal((await job())?.revision ?? 0,revision);
    await award(s,'cross:'+threshold,'member',1,101);
    assert.equal((await job())?.revision,++revision);
    await award(s,'cross:'+threshold,'member',1,101);
    assert.equal((await job())?.revision,revision);
    xp = threshold;
  }
  await award(s,'start','jump',1,102);
  const ordinary = await award(s,'small','jump',1,103);
  const promotion = await award(s,'jump','jump',9500,104);
  assert.ok(ordinary.meta.rows_written < promotion.meta.rows_written);
  t.diagnostic(`D1 writes per XP award (ordinary / promotion): ${ordinary.meta.rows_written} / ${promotion.meta.rows_written}`);
  assert.deepEqual(await s.one("SELECT xp FROM members WHERE user_id='jump'"),{xp:9502});
  assert.deepEqual(await s.one("SELECT revision FROM outbox WHERE id='roles:jump'"),{revision:2});
  await s.run("UPDATE outbox SET status='sent',next_at=130");
  await queueRoleAudits(s,129);
  assert.deepEqual(await s.one("SELECT COUNT(*) AS n FROM outbox WHERE status='pending'"),{n:0});
  await queueRoleAudits(s,130);
  assert.deepEqual(await s.one("SELECT COUNT(*) AS n FROM outbox WHERE status='pending'"),{n:2});
});

test('weekly audits repair a manually removed role, stay bounded, and revisit members who left', async t => {
  const s = createTestStore();
  t.after(() => s.db.close());
  const env = {DISCORD_GUILD_ID:'guild'} as Env;
  const settings = {bot_id:'bot'};
  const now = 100_000;
  await award(s,'first','member',5,now);
  await s.run("INSERT INTO tier_roles VALUES(0,'tier')");
  const roles = new Set(['unrelated']);
  let left = false, adds = 0, memberReads = 0;
  const discord = {
    async getMember(_guild: string, id: string) {
      if (id==='bot') return {roles:['manager']};
      memberReads++;
      if (left) throw new DiscordError('Unknown member',404,0,10007);
      return {roles:[...roles]};
    },
    async getRoles() {
      return [{id:'manager',permissions:String(1n<<28n),position:2},{id:'tier',permissions:'0',position:1}];
    },
    async addRole(_guild: string, _member: string, role: string) { roles.add(role); adds++; },
  } as unknown as DiscordClient;
  await dispatch(s,discord,env,settings,now);
  await award(s,'same','member',10,now+100);
  await queueRoleAudits(s,now+100);
  await dispatch(s,discord,env,settings,now+100);
  assert.equal(memberReads,1);
  roles.delete('tier');
  await queueRoleAudits(s,now+ROLE_AUDIT_INTERVAL_MS);
  await dispatch(s,discord,env,settings,now+ROLE_AUDIT_INTERVAL_MS);
  assert.equal(adds,2);
  assert.deepEqual([...roles],['unrelated','tier']);
  left=true;
  const later=now+2*ROLE_AUDIT_INTERVAL_MS;
  await queueRoleAudits(s,later);
  await dispatch(s,discord,env,settings,later);
  assert.deepEqual(await s.one("SELECT status,next_at FROM outbox WHERE id='roles:member'"),{status:'sent',next_at:later+ROLE_AUDIT_INTERVAL_MS});
  for(const id of ['1','2','3']) await s.run("INSERT INTO outbox(id,kind,payload,status,next_at,created_at) VALUES (?,'roles','{}','sent',1,1)",[id]);
  await queueRoleAudits(s,later);
  assert.deepEqual(await s.all("SELECT id FROM outbox WHERE status='pending' ORDER BY id"),[{id:'1'},{id:'2'}]);
});
