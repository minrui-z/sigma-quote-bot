import type { DiscordClient, DiscordMember, MessagePayload } from './discord/client.ts';
import { DiscordError, MAX_ATTACHMENT_BYTES } from './discord/client.ts';
import { textMessage } from './discord/render.ts';
import type { Store } from './store.ts';
import type { JobRow } from './types.ts';

export const IMAGE_DRAW_PERIODS = [
  '今天', '昨天', '明天', '半夜三點', '星期一早上', '十年後',
  '小時候', '睡醒時', '下班後', '考試前一晚', '週末', '退休後',
] as const;
const ROLE_NAME = '馬鈴薯';
const PAGE_SIZE = 1000;
const MAX_MEMBER_PAGES = 8;
const acknowledgement = () => textMessage('好，等我一下。', true);
const incompleteMembers = () => textMessage('名單還沒讀完，這次先不抽。等一下再叫我。', true);

const eligibleImages = `WITH context AS (SELECT ? AS guild_id,? AS job_id), eligible AS (
  SELECT m.post_id,m.attachment_id,m.filename,m.content_type,m.size,
    COALESCE('sha256:'||m.content_sha256,'attachment:'||m.post_id||':'||m.attachment_id) AS image_key
  FROM quote_media m JOIN posts p ON p.id=m.post_id JOIN quote_sources q ON q.post_id=p.id
  WHERE p.status<>'excluded' AND q.guild_id=(SELECT guild_id FROM context) AND q.media_missing=0
    AND (m.content_type IS NULL OR LOWER(m.content_type) LIKE 'image/%')
    AND typeof(m.size)='integer' AND m.size>0 AND m.size<=${MAX_ATTACHMENT_BYTES}
)`;
// The recent window is the last seven images across all shared output paths.
// Reuploads with the same known bytes share one random ticket and reservation.
export const imageChoices = `${eligibleImages}, ranked AS (
  SELECT *,ROW_NUMBER() OVER(PARTITION BY image_key ORDER BY post_id,attachment_id) AS copy_rank FROM eligible
), pool AS (
  SELECT * FROM ranked WHERE copy_rank=1
), history AS (
  SELECT o.status,o.created_at,o.attempted_at,o.id,pm.sent_at,
    COALESCE('sha256:'||m.content_sha256,
      CASE WHEN json_extract(o.payload,'$.imageKey') LIKE 'sha256:%' THEN json_extract(o.payload,'$.imageKey') END,
      'sha256:'||json_extract(o.payload,'$.attachmentManifest[0].sha256'),
      'attachment:'||json_extract(o.payload,'$.postId')||':'||json_extract(o.payload,'$.attachmentId')) AS image_key
  FROM outbox o LEFT JOIN post_messages pm ON pm.message_id=o.message_id
  LEFT JOIN quote_media m ON m.post_id=json_extract(CASE WHEN json_valid(o.payload) THEN o.payload ELSE '{}' END,'$.postId')
    AND m.attachment_id=json_extract(CASE WHEN json_valid(o.payload) THEN o.payload ELSE '{}' END,'$.attachmentId')
  WHERE o.kind='image_draw' AND o.status IN ('pending','sending','uncertain') AND json_valid(o.payload)
    AND o.id<>(SELECT job_id FROM context)
), recent AS (
  SELECT image_key FROM shared_recent_images
), available AS (
  SELECT m.* FROM pool m
  WHERE NOT EXISTS(SELECT 1 FROM recent r WHERE r.image_key=m.image_key)
    AND NOT EXISTS(SELECT 1 FROM history h WHERE h.status IN ('pending','sending','uncertain') AND h.image_key=m.image_key)
    AND NOT EXISTS(SELECT 1 FROM shared_image_claims c WHERE c.image_key=m.image_key AND c.job_id<>(SELECT job_id FROM context))
)`;
// SQLite counts Unicode code points, while JS validators count UTF-16 units.
// A conservative UTF-8 byte limit preserves normal names and guarantees the
// descriptor is already safe when the atomic insert becomes visible to cron.
const safeFilenameSql = `CASE WHEN typeof(m.filename)='text' AND length(m.filename)>0
  AND length(CAST(m.filename AS BLOB))<=180
  ${[...Array.from({length:32},(_,index)=>index),47,92,127].map(code=>`AND instr(m.filename,char(${code}))=0`).join(' ')}
  THEN m.filename ELSE 'image' END`;
const busyImages = () => textMessage('這幾張還在處理，等一下再抽。', true);

function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value) && BigInt(value) <= 18_446_744_073_709_551_615n;
}

/** Rejection sampling avoids the modulo bias of reducing arbitrary uint32 values. */
function uniformIndex(length: number): number {
  const ceiling = Math.floor(0x1_0000_0000 / length) * length;
  const sample = new Uint32Array(1);
  do { crypto.getRandomValues(sample); } while (sample[0]! >= ceiling);
  return sample[0]! % length;
}

/** Store one chosen person, time and image as a durable send intent. No member
 * list, expiring URL, attachment bytes, XP or ordinary draw-cycle receipt is saved.
 */
export async function queueImageDraw(
  store: Store, discord: DiscordClient, guildId: string, interactionId: string,
  channelId: string, periodInput: unknown, now: number, memberInput?: unknown,
): Promise<MessagePayload> {
  const id = `image-draw:${interactionId}`;
  if (await store.one('SELECT id FROM outbox WHERE id=?', [id])) return acknowledgement();
  const requestedMember = memberInput === undefined || memberInput === null ? null : memberInput;
  if (requestedMember !== null && !isSnowflake(requestedMember)) return textMessage('成員從選單選一位就好。', true);
  let requestedPeriod: string | null = null;
  if (periodInput !== undefined && periodInput !== null) {
    if (typeof periodInput !== 'string' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(periodInput)) {
      return textMessage('時間短短一句就好，80 字內，別換行。', true);
    }
    requestedPeriod = periodInput.trim();
    if (!requestedPeriod || requestedPeriod.length > 80) return textMessage('時間短短一句就好，80 字內，別換行。', true);
  }

  const humans: string[] = [];
  let roleId: string | null = null;
  try {
    if (requestedMember !== null) {
      let member: DiscordMember;
      try { member = await discord.getMember(guildId, requestedMember); }
      catch (error) {
        if (error instanceof DiscordError && error.status === 404) return textMessage('這位現在不在伺服器裡，換一個。', true);
        throw error;
      }
      if (member.user?.id !== requestedMember) return textMessage('這位的資料現在讀不到，等一下再試。', true);
      if (member.user.bot) return textMessage('機器人先不用，找個真人。', true);
      humans.push(requestedMember);
    } else {
      const roles = (await discord.getRoles(guildId)).filter(role => role.name === ROLE_NAME);
      if (!roles.length) return textMessage('找不到「馬鈴薯」這個身分組，先叫管理員看一下。', true);
      if (roles.length !== 1) return textMessage('「馬鈴薯」有兩個以上，我不知道要抽哪個。先整理一下。', true);
      if (!isSnowflake(roles[0]!.id)) return incompleteMembers();
      roleId = roles[0]!.id;
      const seen = new Set<string>();
      let after: string | undefined;
      let complete = false;
      // The member-list endpoint returns every member, paged by the highest user
      // ID. Only a complete list can make every human role member equally likely.
      // https://docs.discord.com/developers/resources/guild#list-guild-members
      for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
        const members: DiscordMember[] = await discord.listGuildMembers(guildId, { limit: PAGE_SIZE, ...(after ? { after } : {}) });
        if (!Array.isArray(members) || members.length > PAGE_SIZE) return incompleteMembers();
        let highest: string | undefined;
        for (const member of members) {
          const user = member.user;
          if (!user || !isSnowflake(user.id) || !Array.isArray(member.roles) || seen.has(user.id) ||
              (after !== undefined && BigInt(user.id) <= BigInt(after))) return incompleteMembers();
          seen.add(user.id);
          if (highest === undefined || BigInt(user.id) > BigInt(highest)) highest = user.id;
          if (!user.bot && member.roles.includes(roleId)) humans.push(user.id);
        }
        if (members.length < PAGE_SIZE) { complete = true; break; }
        if (!highest || (after !== undefined && BigInt(highest) <= BigInt(after))) return incompleteMembers();
        after = highest;
      }
      if (!complete) return incompleteMembers();
    }
  } catch {
    return textMessage(requestedMember !== null ? '我現在讀不到這位成員，等一下再試。' : '我現在讀不到馬鈴薯名單，等一下再試。', true);
  }
  if (!humans.length) return textMessage('馬鈴薯裡現在沒有能抽的人。', true);

  const targetUserId = requestedMember ?? humans[uniformIndex(humans.length)]!;
  const period = requestedPeriod ?? IMAGE_DRAW_PERIODS[uniformIndex(IMAGE_DRAW_PERIODS.length)]!;
  // JSON.parse of this template must retain a real boolean for the recipient
  // mode. SQL integers 0/1 would fail the dispatcher's strict payload checks.
  const template = JSON.stringify({targetUserId,roleId,memberSpecified:requestedMember!==null,period});
  // The complete choice and reservation commit together. Parallel interactions
  // cannot select the same attachment, and no partially built payload is exposed.
  const queued = await store.one<{id:string}>(`${imageChoices}
    INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at)
    SELECT ?,'image_draw',?,json_set(json(?),'$.postId',m.post_id,'$.attachmentId',m.attachment_id,'$.imageKey',m.image_key,
      '$.quotePart',json_object('version',1,'postId',m.post_id,'content',?,
        'sourceAttachmentIds',json_array(m.attachment_id),
        'attachments',json_array(json_object('attachmentId',m.attachment_id,'filename',${safeFilenameSql},
          'contentType',m.content_type,'size',m.size)))),?,?
    FROM available m ORDER BY RANDOM() LIMIT 1 RETURNING id`,
  [guildId,id,id,channelId,template,`<@${targetUserId}>的${period}belike:`,now,now]);
  if (queued) return acknowledgement();
  // A same-interaction winner may have inserted while this request was reading
  // members. Its original recipient/time/image remain the only durable choice.
  const state = await store.one<{state:string}>(`${eligibleImages}
    SELECT CASE
      WHEN EXISTS(SELECT 1 FROM outbox WHERE id=(SELECT job_id FROM context)) THEN 'queued'
      WHEN EXISTS(SELECT 1 FROM eligible) THEN 'busy'
      ELSE 'empty' END AS state`, [guildId,id]);
  if (state?.state === 'queued') return acknowledgement();
  if (state?.state === 'busy') return busyImages();
  return textMessage('圖庫現在沒東西能抽，先讓我收幾張。', true);
}

/** A different feature can have posted a queued image before its first attempt.
 * Replace only a send that has not happened (or has been reconciled as absent).
 * The recipient and requested time remain fixed. The authoritative claim still
 * runs on actual downloaded bytes immediately before sending.
 */
export async function refreshQueuedImage(store:Store,guildId:string,job:JobRow,now:number,owner:string):Promise<JobRow|null> {
  const p=JSON.parse(job.payload);
  const template=JSON.stringify({targetUserId:p.targetUserId,roleId:p.roleId,memberSpecified:p.memberSpecified,period:p.period});
  return store.one<JobRow>(`${imageChoices}, chosen AS (SELECT * FROM available ORDER BY RANDOM() LIMIT 1)
    UPDATE outbox SET status='pending',next_at=?,payload=(
      SELECT json_set(json(?),'$.postId',m.post_id,'$.attachmentId',m.attachment_id,'$.imageKey',m.image_key,
        '$.quotePart',json_object('version',1,'postId',m.post_id,'content',?,
          'sourceAttachmentIds',json_array(m.attachment_id),
          'attachments',json_array(json_object('attachmentId',m.attachment_id,'filename',${safeFilenameSql},
            'contentType',m.content_type,'size',m.size)))) FROM chosen m)
    WHERE id=? AND revision=? AND status IN ('pending','sending','uncertain') AND EXISTS(SELECT 1 FROM chosen)
      AND EXISTS(SELECT 1 FROM locks WHERE name=? AND owner=?)
    RETURNING *`,[guildId,job.id,now,template,`<@${p.targetUserId}>的${p.period}belike:`,job.id,job.revision,`delivery:${job.id}`,owner]);
}
