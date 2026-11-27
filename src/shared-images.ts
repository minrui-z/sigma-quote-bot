import type { QuoteAttachmentManifest } from './discord/media.ts';
import type { Bind, Store } from './store.ts';

export const SHARED_IMAGE_ROOT_KINDS = ['image_draw','ambient','mention','daily'] as const;
export const recentImageKeysSql = `SELECT image_key FROM shared_image_deliveries
  ORDER BY sent_at DESC,message_id DESC,position DESC LIMIT 7`;
export type SharedImageStatement = [string,Bind[]];

function imageKeys(manifest:readonly QuoteAttachmentManifest[],allowDuplicates=false):string[]|null {
 if(!Array.isArray(manifest)||manifest.length>10)return null;
 const keys:string[]=[];
 for(const image of manifest){
  if(!image||typeof image.sha256!=='string'||!/^[a-f0-9]{64}$/.test(image.sha256))return null;
  keys.push(`sha256:${image.sha256}`);
 }
 return allowDuplicates||new Set(keys).size===keys.length?keys:null;
}

/** Reserve a whole prepared batch in one write statement. Unknown outcomes keep
 * their claims until reconciliation/cancellation, rather than expiring on time. */
export async function claimSharedImages(
 store:Store,jobId:string,manifest:readonly QuoteAttachmentManifest[],now:number,
):Promise<boolean> {
 const keys=imageKeys(manifest);
 if(!keys||!jobId||!Number.isFinite(now))return false;
 if(!keys.length)return true;
 const claimed=await store.all<{image_key:string}>(`WITH wanted AS (
   SELECT value AS image_key FROM json_each(?)
 ) INSERT INTO shared_image_claims(image_key,job_id,created_at)
 SELECT w.image_key,?,? FROM wanted w
 WHERE NOT EXISTS(SELECT 1 FROM shared_recent_images r JOIN wanted k ON k.image_key=r.image_key)
   AND NOT EXISTS(SELECT 1 FROM shared_image_claims c JOIN wanted k ON k.image_key=c.image_key WHERE c.job_id<>?)
 ON CONFLICT(image_key) DO UPDATE SET job_id=excluded.job_id
   WHERE shared_image_claims.job_id=excluded.job_id
 RETURNING image_key`,[JSON.stringify(keys),jobId,now,jobId]);
 return claimed.length===keys.length;
}

export function releaseSharedImagesStatements(jobId:string):SharedImageStatement[] {
 return [['DELETE FROM shared_image_claims WHERE job_id=?',[jobId]]];
}

/** Add to the caller's successful-send transaction. message/position identity
 * makes repeated completion or late reconciliation safe without reranking it. */
export function sharedImageDoneStatements(
 jobId:string,messageId:string,manifest:readonly QuoteAttachmentManifest[],deliveredAt:number,
):SharedImageStatement[] {
 // An old, already-sent batch can contain duplicate uploads. Reconciliation
 // records what really appeared; only new claims reject duplicate content.
 const keys=imageKeys(manifest,true);
 if(!keys||!jobId||!messageId||!Number.isFinite(deliveredAt))throw new Error('Invalid shared image delivery receipt');
 const statements:SharedImageStatement[]=[];
 if(keys.length)statements.push([
  `INSERT OR IGNORE INTO shared_image_deliveries(message_id,position,job_id,image_key,sent_at)
   SELECT ?,CAST(key AS INTEGER),?,value,? FROM json_each(?)`,
  [messageId,jobId,deliveredAt,JSON.stringify(keys)],
 ]);
 return [...statements,...releaseSharedImagesStatements(jobId)];
}
