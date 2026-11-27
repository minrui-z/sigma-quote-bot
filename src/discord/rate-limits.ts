import type { Store } from '../store.ts';

// Discord's bucket ID omits the top-level resource. Interaction webhooks have
// their own limits and are outside the bot's global limit.
// https://docs.discord.com/developers/topics/rate-limits
export interface DiscordRoute {
  family: 'bot' | 'webhook' | 'cdn';
  template: string;
  major: string;
}

export interface DiscordLimit {
  isBotGlobal: boolean;
  recorded: boolean;
  retryAfterMs: number;
}

export async function discordRoute(path: string, method: string): Promise<DiscordRoute> {
  const [resource, id, ...tail] = path.split('?')[0]!.slice(1).split('/');
  if (resource === 'webhooks') {
    // A webhook ID + token can be one major parameter. Only the digest is
    // allowed into settings or bucket keys, including for interaction tokens.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tail[0]));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return { family: 'webhook', template: method + '/webhooks/:id/:token/messages/@original', major: 'webhooks/' + id + '/' + hash };
  }
  if (resource === 'guilds' || resource === 'channels') {
    // Messages, reactions, guild members and roles all alternate collection
    // names with object IDs (or the emoji). Query cursors never affect a bucket.
    const suffix = tail.map((part, index) => index % 2 === 0 ? part : ':id');
    return { family: 'bot', template: [method, resource, ':id', ...suffix].join('/'), major: resource + '/' + id };
  }
  return { family: 'bot', template: method + '/' + resource + '/@me', major: '' };
}

function secondsMs(value: unknown): number {
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '') return 0;
  const ms = Math.ceil(Number(value) * 1000);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
}

function resetDelay(headers: Headers, now: number): number {
  return secondsMs(headers.get('X-RateLimit-Reset-After')) || Math.max(0, secondsMs(headers.get('X-RateLimit-Reset')) - now);
}

export function discordRetryDelay(headers: Headers, bodyRetry: unknown, now: number, rateLimited: boolean): number {
  const header = headers.get('Retry-After');
  const dateMs = header && /^[A-Za-z]{3},/.test(header) ? Date.parse(header) - now : 0;
  const retry = Math.max(secondsMs(bodyRetry), secondsMs(header), Number.isFinite(dateMs) ? dateMs : 0);
  if (!rateLimited) return retry;
  return Math.max(1000, retry || resetDelay(headers, now));
}

const scopedSetting = 'discord_route_retry';
// Only endpoint templates and server-provided bucket IDs are kept here. A warm
// isolate can learn shared aliases from successful responses without D1 writes.
class BucketMemory {
  buckets = new Map<string, string>();
  deadlines = new Map<string, number>();
  persisted = new Map<string, number>();

  extend(keys: string[], until: number, saved = false): void {
    for (const key of keys) {
      this.deadlines.set(key, Math.max(this.deadlines.get(key) || 0, until));
      if (saved) this.persisted.set(key, Math.max(this.persisted.get(key) || 0, until));
    }
  }

  prune(now: number): void {
    for (const [key, deadline] of this.deadlines) {
      if (deadline <= now) { this.deadlines.delete(key); this.persisted.delete(key); }
    }
  }
}
const bindingMemory = new WeakMap<D1Database, BucketMemory>();

function routeKey(route: DiscordRoute, template = route.template): string {
  return 'route|' + route.major + '|' + template;
}
function bucketKey(route: DiscordRoute, bucket: string): string {
  return 'bucket|' + route.family + '|' + route.major + '|' + bucket;
}

export class DiscordRateLimits {
  private readonly memory: BucketMemory;
  private loaded?: Promise<void>;
  private usedReserve = false;

  constructor(private readonly store?: Store, snapshot?: Record<string, string>, readonly clock: () => number = Date.now) {
    this.memory = (store && bindingMemory.get(store.db)) || new BucketMemory();
    if (store) bindingMemory.set(store.db, this.memory);
    this.memory.prune(clock());
    if (snapshot) this.readSnapshot(snapshot);
    if (snapshot || !store) this.loaded = Promise.resolve();
  }

  private readSnapshot(settings: Record<string, string>): void {
    const now = this.clock();
    const globalUntil = Number(settings.discord_retry_at);
    if (globalUntil > now) this.memory.extend(['bot-global'], globalUntil, true);
    if (!settings[scopedSetting]) return;
    const limits = JSON.parse(settings[scopedSetting]) as Record<string, number>;
    for (const [key, until] of Object.entries(limits)) {
      if (Number.isFinite(until) && until > now) this.memory.extend([key], until, true);
    }
  }

  async blocked(route: DiscordRoute): Promise<DiscordLimit | undefined> {
    // Scheduled work supplies its already-read settings. Ad-hoc work reads
    // just two primary keys, once and only if it actually contacts Discord.
    this.loaded ??= this.store!.all<{key: string; value: string}>(
      'SELECT key,value FROM settings WHERE key IN (?,?)', ['discord_retry_at', scopedSetting],
    ).then(rows => this.readSnapshot(Object.fromEntries(rows.map(row => [row.key, row.value]))));
    await this.loaded;
    const now = this.clock();
    const globalUntil = this.memory.deadlines.get('bot-global') || 0;
    if (route.family === 'bot' && globalUntil > now)
      return { isBotGlobal: true, recorded: (this.memory.persisted.get('bot-global') || 0) >= globalUntil, retryAfterMs: globalUntil - now };
    const bucket = this.memory.buckets.get(route.template);
    const keys = [routeKey(route)];
    if (bucket) keys.push(bucketKey(route, bucket));
    if (route.family === 'webhook') keys.push('webhook-global');
    const until = Math.max(...keys.map(key => this.memory.deadlines.get(key) || 0));
    if (until > now) return { isBotGlobal: false, recorded: keys.some(key => (this.memory.persisted.get(key) || 0) >= until), retryAfterMs: until - now };
  }

  learn(route: DiscordRoute, headers: Headers, ok: boolean): void {
    const bucket = headers.get('X-RateLimit-Bucket');
    if (bucket) this.memory.buckets.set(route.template, bucket);
    if (ok && headers.get('X-RateLimit-Remaining') === '0') {
      const now = this.clock();
      const delay = resetDelay(headers, now);
      if (delay > 0) this.memory.extend(this.keys(route), now + delay);
    }
  }

  private keys(route: DiscordRoute): string[] {
    const bucket = this.memory.buckets.get(route.template);
    if (!bucket) return [routeKey(route)];
    // Save aliases already observed on this bucket so a later cold worker can
    // admit or defer them before making any HTTP request of its own.
    const keys = [bucketKey(route, bucket)];
    for (const [template, aliasBucket] of this.memory.buckets) {
      if (bucket === aliasBucket) keys.push(routeKey(route, template));
    }
    return keys;
  }

  private async save(sql: string, args: (string | number)[]): Promise<boolean> {
    if (!this.store) return false;
    try {
      if (this.store.queries < this.store.maxQueries) await this.store.run(sql, args);
      else {
        // Invocation budgets reserve one emergency write beyond normal work.
        if (this.usedReserve) return false;
        this.usedReserve = true;
        await this.store.statement(sql, args).run();
      }
      return true;
    } catch {
      // Keep the original 429 and retry delay even when D1 is unavailable.
      console.warn('discord_rate_limit_save_failed');
      return false;
    }
  }

  async limited(route: DiscordRoute, headers: Headers, body: { global?: unknown; retry_after?: unknown }): Promise<DiscordLimit> {
    const now = this.clock();
    const retryAfterMs = discordRetryDelay(headers, body.retry_after, now, true);
    const until = now + retryAfterMs;
    const scope = headers.get('X-RateLimit-Scope')?.toLowerCase();
    const global = body.global === true || headers.get('X-RateLimit-Global')?.toLowerCase() === 'true' || scope === 'global';
    const scoped = body.global === false || scope === 'user' || scope === 'shared' || !!headers.get('X-RateLimit-Bucket');
    // Unidentified bot 429s retain the previous conservative global fallback.
    if (route.family === 'bot' && (global || !scoped)) {
      this.memory.extend(['bot-global'], until);
      const recorded = await this.save(`INSERT INTO settings VALUES ('discord_retry_at',?) ON CONFLICT(key) DO UPDATE
        SET value=CAST(MAX(CAST(settings.value AS INTEGER),CAST(excluded.value AS INTEGER)) AS TEXT)
        WHERE CAST(settings.value AS INTEGER)<CAST(excluded.value AS INTEGER)`, [String(until)]);
      if (recorded) this.memory.extend(['bot-global'], until, true);
      return { isBotGlobal: true, retryAfterMs, recorded };
    }
    const keys = route.family === 'webhook' && (global || !scoped) ? ['webhook-global'] : this.keys(route);
    this.memory.extend(keys, until);
    const additions = JSON.stringify(Object.fromEntries(keys.map(key => [key, until])));
    // Merge in SQLite, keeping the longest deadline. Independent workers can
    // never replace each other's active limits. Expired keys disappear on write.
    const recorded = await this.save(`INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=(
      SELECT json_group_object(name,deadline) FROM (
        SELECT name,MAX(deadline) AS deadline FROM (
          SELECT key AS name,value AS deadline FROM json_each(settings.value) WHERE value>?
          UNION ALL SELECT key,value FROM json_each(excluded.value)
        ) GROUP BY name
      )
    )`, [scopedSetting, additions, now]);
    if (recorded) this.memory.extend(keys, until, true);
    return { isBotGlobal: false, retryAfterMs, recorded };
  }
}

export function discordRateLimits(store: Store, settings?: Record<string, string>, clock?: () => number): DiscordRateLimits {
  return new DiscordRateLimits(store, settings, clock);
}
