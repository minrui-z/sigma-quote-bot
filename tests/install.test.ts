import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createTestStore } from './helpers/d1.ts';

test('install enables a new quote database and preserves the live server when repeated', async t => {
  const store = createTestStore();
  t.after(() => store.db.close());
  const initialize = readFileSync(new URL('../scripts/initialize-quotes.sql', import.meta.url), 'utf8');
  const started = Date.now();
  store.db.sqlite.exec(initialize);
  const settings = await store.settings();
  assert.equal(settings.content_mode, 'discord_quotes_v1');
  assert.equal(settings.quote_enabled, 'true');
  assert.equal(settings.maintenance_mode, 'false');
  const cutover = Number(settings.quote_cutover_at);
  assert.ok(cutover >= started - 1000 && cutover <= Date.now());
  assert.equal(await store.one('SELECT 1 FROM chat_channels'), null);
  assert.equal(await store.one('SELECT 1 FROM posts'), null);

  await store.set('quote_enabled', 'false');
  await store.set('maintenance_mode', 'true');
  await store.set('quote_cutover_at', '1000');
  await store.run("INSERT INTO chat_channels(channel_id,enabled,cursor) VALUES('11',1,'200')");
  await store.run("INSERT INTO members(user_id,xp,updated_at) VALUES ('33',150,1000)");
  store.db.sqlite.exec(initialize);
  const after = await store.settings();
  assert.equal(after.quote_enabled, 'false');
  assert.equal(after.maintenance_mode, 'true');
  assert.equal(after.quote_cutover_at, '1000');
  assert.deepEqual(await store.one("SELECT enabled,cursor FROM chat_channels WHERE channel_id='11'"), {enabled:1,cursor:'200'});
  assert.deepEqual(await store.one("SELECT xp FROM members WHERE user_id='33'"), {xp:150});
});
