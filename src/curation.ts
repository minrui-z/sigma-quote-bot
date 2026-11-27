import { Store } from './store.ts';
import { keywordFrequencies, scoreKeywordFrequencies } from './domain/keywords.ts';
import { dayKey, isDailyDue } from './domain/time.ts';

const pendingWeeklyWinners = `FROM weekly_winners w INDEXED BY weekly_winners_pending
 CROSS JOIN featured f ON f.post_id=w.post_id CROSS JOIN posts p ON p.id=w.post_id
 WHERE w.notification_queued=0 AND (f.active=1 OR f.retired=1) AND p.status<>'excluded'`;

/** Evaluated in the same statement that acquires the scheduled task's lease. */
export function curationWork(now:number):[string,(number|string)[]] {
 return [`EXISTS(SELECT 1 FROM featured INDEXED BY featured_unindexed WHERE active=1 AND keywords_indexed=0)
  OR EXISTS(SELECT 1 FROM featured INDEXED BY featured_keywords_pending WHERE active=1 AND keywords_indexed=1 AND keywords_ready=0)
  OR (EXISTS(SELECT 1 ${pendingWeeklyWinners})
      AND EXISTS(SELECT 1 FROM settings WHERE key IN ('featured_channel','post_channel') AND value<>''))
  OR (?=1 AND NOT EXISTS(SELECT 1 FROM archaeology WHERE day=?)
      AND EXISTS(SELECT 1 FROM settings WHERE key='archaeology_enabled' AND value='true')
      AND EXISTS(SELECT 1 FROM settings WHERE key='featured_channel' AND value<>'')
      AND EXISTS(SELECT 1 FROM featured WHERE active=1))`,[Number(isDailyDue(now)),dayKey(now)]];
}

export async function curate(s:Store,settings:Record<string,string>,now:number):Promise<void> {
 await updateKeywords(s);
 const weeklyChannel=settings.featured_channel||settings.post_channel;
 if(weeklyChannel) {
  // Start with pending winners. D1 commits the queue + marker atomically.
  // https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
  await s.batch([
   [`INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
   SELECT 'weekly:'||w.week||':'||w.post_id,'weekly',?,json_object('postId',w.post_id,'week',w.week),?,?
   ${pendingWeeklyWinners} ORDER BY w.selected_at,w.post_id LIMIT 16`,[weeklyChannel,now,now]],
   [`UPDATE weekly_winners SET notification_queued=1 WHERE notification_queued=0
    AND EXISTS(SELECT 1 FROM outbox WHERE outbox.id='weekly:'||weekly_winners.week||':'||weekly_winners.post_id)`,[]],
  ]);
 }
 if(settings.archaeology_enabled!=='true'||!settings.featured_channel||!isDailyDue(now)) return;
 const day=dayKey(now);
 if(await s.one('SELECT day FROM archaeology WHERE day=?',[day])) return;
 let cycle=(await s.one<{cycle:number}>('SELECT COALESCE(MAX(cycle),0) AS cycle FROM archaeology'))!.cycle;
 let post=await unseen(s,cycle);
 if(!post) {cycle++;post=await unseen(s,cycle);}
 if(!post) return;
 await s.batch([
  ['INSERT OR IGNORE INTO archaeology(day,post_id,cycle) VALUES (?,?,?)',[day,post.post_id,cycle]],
  [`INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
   SELECT 'daily:'||day,'daily',?,json_object('postId',post_id,'day',day),?,? FROM archaeology WHERE day=?`,[settings.featured_channel,now,now,day]],
 ]);
}

/** Segment one new document, then score one document using SQL corpus frequencies.
 * Previously indexed posts are never re-segmented. A tied batch is fully indexed before scoring.
 */
async function updateKeywords(s:Store):Promise<void> {
 const unindexed=await s.one<{post_id:string;text:string}>(`SELECT f.post_id,p.text FROM featured f JOIN posts p ON p.id=f.post_id
   WHERE f.active=1 AND f.keywords_indexed=0 ORDER BY f.selected_at,f.post_id LIMIT 1`);
 if(unindexed) {
  const terms=[...keywordFrequencies(unindexed.text)].map(([word,frequency])=>({word,frequency}));
  await s.batch([
   [`INSERT OR IGNORE INTO keyword_terms(post_id,word,frequency)
     SELECT ?,json_extract(value,'$.word'),json_extract(value,'$.frequency') FROM json_each(?)`,[unindexed.post_id,JSON.stringify(terms)]],
   ['UPDATE featured SET keywords_indexed=1 WHERE post_id=?',[unindexed.post_id]],
  ]);
 }
 const pending=await s.one<{post_id:string}>(`SELECT post_id FROM featured WHERE active=1 AND keywords_indexed=1 AND keywords_ready=0
   AND NOT EXISTS(SELECT 1 FROM featured WHERE active=1 AND keywords_indexed=0)
   ORDER BY selected_at,post_id LIMIT 1`);
 if(!pending) return;
 const stats=await s.all<{word:string;frequency:number;document_count:number;document_frequency:number}>(`
   SELECT target.word,target.frequency,
     (SELECT COUNT(*) FROM featured WHERE active=1) AS document_count,
     (SELECT COUNT(*) FROM keyword_terms corpus JOIN featured f ON f.post_id=corpus.post_id
       WHERE corpus.word=target.word AND f.active=1) AS document_frequency
   FROM keyword_terms target WHERE target.post_id=?
     AND NOT EXISTS(SELECT 1 FROM featured WHERE active=1 AND keywords_indexed=0)`,[pending.post_id]);
 const words=scoreKeywordFrequencies(new Map(stats.map(term=>[term.word,term.frequency])),
   stats[0]?.document_count??0,new Map(stats.map(term=>[term.word,term.document_frequency])));
 await s.batch([
  [`INSERT OR IGNORE INTO keywords(post_id,word,origin)
    SELECT ?,value,'auto' FROM json_each(?)
    WHERE EXISTS(SELECT 1 FROM featured WHERE post_id=? AND active=1)
      AND NOT EXISTS(SELECT 1 FROM featured WHERE active=1 AND keywords_indexed=0)`,[pending.post_id,JSON.stringify(words),pending.post_id]],
  [`UPDATE featured SET keywords_ready=1 WHERE post_id=? AND active=1
    AND NOT EXISTS(SELECT 1 FROM featured WHERE active=1 AND keywords_indexed=0)`,[pending.post_id]],
 ]);
}
async function unseen(s:Store,cycle:number) {
 return s.one<{post_id:string}>(`SELECT f.post_id FROM featured f WHERE f.active=1 AND NOT EXISTS(SELECT 1 FROM archaeology a WHERE a.post_id=f.post_id AND a.cycle=? AND a.sent_at IS NOT NULL) ORDER BY RANDOM() LIMIT 1`,[cycle]);
}
