import type { JobRow, PostRow } from './types.ts';
export type Bind = string | number | null;
export class WorkLimit extends Error { constructor() { super('Batch query budget reached'); } }
// D1 batch is transactional: https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
export class Store {
 queries = 0;
 constructor(public db: D1Database, public maxQueries = 44) {}
 statement(sql: string, args: Bind[] = []): D1PreparedStatement { return this.db.prepare(sql).bind(...args); }
 count(n = 1) { if (this.queries + n > this.maxQueries) throw new WorkLimit(); this.queries += n; }
 async one<T>(sql: string, args: Bind[] = []): Promise<T | null> { this.count(); return this.statement(sql,args).first<T>(); }
 async all<T>(sql: string, args: Bind[] = []): Promise<T[]> { this.count(); return (await this.statement(sql,args).all<T>()).results; }
 async run(sql: string,args: Bind[] = []) { this.count(); return this.statement(sql,args).run(); }
 async batch(statements: [string, Bind[]][]) { this.count(statements.length); return this.db.batch(statements.map(([s,a])=>this.statement(s,a))); }
 async settings(): Promise<Record<string,string>> { return Object.fromEntries((await this.all<{key:string;value:string}>('SELECT * FROM settings')).map(r=>[r.key,r.value])); }
 async set(key: string, value: string) { await this.run('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',[key,value]); }
 async deferDiscord(until:number) {await this.run("INSERT INTO settings VALUES ('discord_retry_at',?) ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(settings.value AS INTEGER),CAST(excluded.value AS INTEGER)) AS TEXT)",[String(until)]);}
 async enqueue(id: string,kind: string,channelId: string|null,payload: unknown,now: number) {
  // Operational notices are retained for diagnostics, never sent to Discord.
  return this.run('INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at,status) VALUES (?,?,?,?,?,?,?)',[id,kind,channelId,JSON.stringify(payload),now,now,kind==='notice'?'suppressed':'pending']);
 }
 async lock(name:string,now:number,ttl=55_000,when?:[string,Bind[]]): Promise<string|null> {
  const owner=crypto.randomUUID();
  const row=await this.one<{owner:string}>(`INSERT INTO locks(name,owner,until_ms)
   SELECT ?,?,? WHERE ${when?.[0]??'1'}
   ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,until_ms=excluded.until_ms
   WHERE locks.until_ms<=? RETURNING owner`,[name,owner,now+ttl,...(when?.[1]??[]),now]);
  return row?.owner===owner?owner:null;
 }
 async unlock(name:string,owner:string) { await this.db.prepare('DELETE FROM locks WHERE name=? AND owner=?').bind(name,owner).run(); }
 // Only the fixed, server-wide scheduled tasks use persistent slots. Clearing
 // ownership preserves the primary-key entry for the next minute's update.
 async releaseTaskSlot(name:string,owner:string) {
  await this.db.prepare("UPDATE locks SET owner='',until_ms=0 WHERE name=? AND owner=?").bind(name,owner).run();
 }
 async post(id:string) { return this.one<PostRow>('SELECT * FROM posts WHERE id=?',[id]); }
 async featured(): Promise<PostRow[]> { return this.all<PostRow>(`SELECT p.*,f.votes,f.selected_at,f.week AS selected_week FROM featured f JOIN posts p ON p.id=f.post_id WHERE f.active=1 ORDER BY f.selected_at DESC,p.id`); }
 async alert(key:string,message:string,settings:Record<string,string>,now:number) {
  const channel=settings.admin_channel || settings.featured_channel || settings.post_channel;
  await this.enqueue(`notice:${key}:${new Date(now).toISOString().slice(0,10)}`,'notice',channel||null,{message},now);
 }
 async nextJobs(now:number,kinds?:string): Promise<JobRow[]> {
  return this.all<JobRow>(`SELECT * FROM outbox WHERE status IN ('pending','uncertain','sending') AND next_at<=? ${kinds || ''} ORDER BY CASE kind WHEN 'roles' THEN 1 ELSE 0 END,next_at,created_at LIMIT 2`,[now]);
 }
}
export function safeError(error:unknown):string {
 if(error instanceof Error) return error.message.replace(/(Bot |Bearer )[\w.-]+/g,'$1[redacted]').replace(/([?&]access_token=)[^&\s]+/g,'$1[redacted]').slice(0,300);
 return 'Unknown error';
}
