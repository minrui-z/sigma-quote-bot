import assert from 'node:assert/strict';
import test from 'node:test';
import { DiscordClient } from '../src/discord/client.ts';
import { handleInteraction } from '../src/interactions.ts';
import { dispatch } from '../src/outbox.ts';
import { Store, type Bind } from '../src/store.ts';
import type { Env } from '../src/types.ts';
import { createTestDb } from './helpers/d1.ts';

test('withdrawal after a job is read invalidates the send intent before any Discord call', async t => {
  const db = createTestDb();
  t.after(() => db.close());
  const now = Date.parse('2026-09-23T12:00:00Z');
  const env: Env = {
    DB: db, TASKS: { run: async () => {} }, DISCORD_APPLICATION_ID: '10', DISCORD_GUILD_ID: '20',
    DISCORD_BOT_TOKEN: 'not-a-token', DISCORD_PUBLIC_KEY: '',
  };
  let sends = 0;
  const discord = {
    sendMessage: async () => { sends++; return { id: '999', timestamp: new Date(now).toISOString() }; },
  } as unknown as DiscordClient;
  let withdrawalHappened = false;
  class InterleavedStore extends Store {
    override async run(sql: string, args: Bind[] = []) {
      if (!withdrawalHappened && /UPDATE outbox SET status='sending'/.test(sql)) {
        withdrawalHappened = true;
        // Model a separate admin interaction after dispatch's read/validation,
        // immediately before its optimistic send-intent write.
        const result = await handleInteraction({
          guild_id: '20', member: { user: { id: '30' }, permissions: '32' },
          data: { name: 'sig', options: [{ name: '撤選', options: [{ name: '貼文', value: 'ABC' }] }] },
        }, env, new Store(db, 1000), discord, now);
        assert.match(result.content!, /已撤選/);
      }
      return super.run(sql, args);
    }
  }
  const store = new InterleavedStore(db, 1000);
  await store.run(`INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES ('ABC','example_author','怕鬼的西格馬','https://example.org/@example_author/post/ABC','post',?,'posted')`, [now]);
  await store.run("INSERT INTO featured(post_id,week,votes,selected_at) VALUES ('ABC','2026-09-14',10,?)", [now]);
  await store.enqueue('weekly:ABC', 'weekly', '50', { postId: 'ABC' }, now);
  await dispatch(store, discord, env, {}, now);
  assert.equal(withdrawalHappened, true);
  assert.equal(sends, 0);
  assert.deepEqual(await store.one("SELECT status,revision FROM outbox WHERE id='weekly:ABC'"), { status: 'cancelled', revision: 2 });
});
