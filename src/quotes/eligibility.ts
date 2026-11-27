import type { DiscordMessage } from '../discord/client.ts';
type MentionFields = Pick<DiscordMessage, 'content' | 'mentions' | 'mention_roles' | 'mention_everyone'>;

/** Do not archive a quote that tags people, roles or a whole channel. Resolved
 * metadata catches reply mentions; raw markers are excluded even inside code.
 */
export function hasDiscordMentions(message: MentionFields): boolean {
 return !!message.mentions?.length || !!message.mention_roles?.length || !!message.mention_everyone ||
  /<@(?:!|&)?\d+>|@(?:everyone|here)\b/iu.test(message.content);
}

// Invitations need an explicit request to join, do something together, or RSVP.
// Merely mentioning an activity, food or a holiday is not enough to exclude it.
const PERSON = String.raw`(?:有(?:人|誰)|誰)`;
const WHEN = String.raw`(?:(?:今天|明天|後天|今晚|明晚|週末|週[一二三四五六日天]|星期[一二三四五六日天]|禮拜[一二三四五六日天])(?:早上|中午|下午|晚上)?\s*)?`;
const WILLING = String.raw`(?:想|要|有空|願意)(?![我你他她它您]|叫|讓)`;
const ACTION = String.raw`(?:吃飯|吃火鍋|吃宵夜|吃燒肉|喝酒|喝咖啡|聚餐|唱歌|跨年|烤肉|爬山|露營|桌遊|看電影|打\s*(?:lol|英雄聯盟|valorant|apex|遊戲|電動|球|麻將|牌))`;
const CLAUSE = String.raw`[^。！？!?]`;
const ACTIVITY_INVITATIONS = [
 new RegExp(`${PERSON}${WHEN}${WILLING}${CLAUSE}{0,16}一起`, 'iu'),
 /(?:要不要|想不想|有沒有要)[^。！？!?]{0,8}一起/iu,
 new RegExp(`${PERSON}${WHEN}${WILLING}${CLAUSE}{0,8}${ACTION}${CLAUSE}{0,10}(?:嗎|[?？]|$)`, 'iu'),
 new RegExp(`(?:大家|各位)(?:要不要|想不想|有沒有要)${CLAUSE}{0,8}${ACTION}`, 'iu'),
 /(?:想來|要來|想去|要去|想參加|要參加|參加|會來|有興趣|要的|想一起|可以來|能來|有空)[^。！？!?]{0,12}(?:按(?:個|一下)?(?:表情|反應|讚|愛心)|\+\s*1|報名)/iu,
];

/** Shared by automatic scans, manual imports and cleanup of existing sources. */
export function quoteExclusionReason(message: MentionFields): 'mentions' | 'activity' | null {
 if (hasDiscordMentions(message)) return 'mentions';
 const content = message.content.normalize('NFKC').replace(/\s+/gu, ' ').trim();
 return ACTIVITY_INVITATIONS.some(pattern => pattern.test(content)) ? 'activity' : null;
}
