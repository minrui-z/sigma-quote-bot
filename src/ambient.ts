import type { DiscordMessage } from './discord/client.ts';
import { normalizeChatText } from './domain/xp.ts';
import type { Bind, Store } from './store.ts';

/** A live human message may count even when it contains only an image/sticker.
 * The receipt stores only IDs and time; the original chat body is not retained.
 */
export function ambientMessageStatement(message: DiscordMessage, now: number): [string, Bind[]] | null {
 const at=Date.parse(message.timestamp);
 if(!message.id || !message.channel_id || !message.author?.id || message.author.bot || message.webhook_id || message.edited_timestamp ||
    message.interaction || message.interaction_metadata || message.application_id ||
    (message.type!==undefined&&message.type!==0&&message.type!==19) ||
    !Number.isFinite(at) || at>now+60_000 || now-at>300_000 ||
    /^[!/]/u.test(normalizeChatText(message.content))) return null;
 return [`INSERT OR IGNORE INTO ambient_messages(message_id,channel_id,at)
   SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM settings WHERE key='ambient_enabled' AND value='true')
    AND EXISTS(SELECT 1 FROM chat_channels WHERE channel_id=? AND enabled=1)
    AND EXISTS(SELECT 1 FROM ambient_state WHERE id=1 AND ?>=enabled_at)`,
   [message.id,message.channel_id,at,message.channel_id,at]];
}

export async function queueAmbientMessage(store: Store, message: DiscordMessage, now: number): Promise<boolean> {
 const statement=ambientMessageStatement(message,now);
 if(!statement) return false;
 return !!(await store.run(...statement)).meta.changes;
}
