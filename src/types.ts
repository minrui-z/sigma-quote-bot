export type TaskKind = 'quote_scan' | 'quote_collect' | 'chat' | 'votes' | 'curate' | 'outbox' | 'maintenance';
export interface Env {
 DB: D1Database;
 TASKS?: { run(kind: TaskKind, channelId?: string): Promise<void> };
 DISCORD_BOT_TOKEN: string;
 DISCORD_APPLICATION_ID: string;
 DISCORD_PUBLIC_KEY: string;
 DISCORD_GUILD_ID: string;
 /** One-time pause deadline in Unix milliseconds; expires without any D1 access. */
 D1_PAUSED_UNTIL?: string;
}
export interface PostRow {
 id: string; author: string; text: string; url: string; published_at: string | null;
 image_url: string | null; kind: 'post' | 'quote'; first_seen: number; status: string;
 message_id: string | null; channel_id: string | null; delivered_at: number | null; week: string | null;
 votes?: number; selected_at?: number; selected_week?: string;
 is_ghost?: number;
}
export interface JobRow {
 id: string; kind: string; channel_id: string | null; payload: string; status: string;
 created_at: number; next_at: number; attempted_at: number | null; attempts: number;
 message_id: string | null; error: string | null; revision: number;
}
export interface VoteTask {
 run_id: string; post_id: string; state: string; done: number; votes: number | null;
 message_id: string; channel_id: string; week: string; kind: 'live' | 'close';
 updated_at: number; last_error: string | null;
}
