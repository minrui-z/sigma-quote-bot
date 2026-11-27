import { BOT_DISPLAY_NAME } from './commands.ts';
import { noMentions, type MessagePayload } from "./client";

export interface RenderPost {
  id: string;
  author: string;
  text: string;
  url: string;
  publishedAt?: string | null;
  imageUrl?: string | null;
  selectedWeek?: string | null;
  votes?: number | null;
}

function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const truncated = value.slice(0, max - 1);
  return `${truncated.replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function escapeMarkdown(value: string): string {
  return value.replace(/([\\`*_~|\[\]<>])/g, "\\$1");
}

/** User-facing post text contains no source URLs or administrative metadata. */
export function postText(value: string): string {
  return value.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gu, '$1')
    .replace(/https?:\/\/[^\s<>]+|www\.[^\s<>]+/giu, '').trim();
}

/** All post copies are text-only, including older rows that still have image URLs. */
export function renderPost(post: RenderPost, options: { title?: string; marker?: string; replyTo?: string } = {}): MessagePayload {
  return noMentions({
    content: clip(escapeMarkdown(postText(post.text)) || '這篇沒留文字。', 2000),
    ...(options.replyTo ? { message_reference: { message_id: options.replyTo, fail_if_not_exists: false } } : {}),
  });
}

export function textMessage(content: string, ephemeral = false): MessagePayload {
  return noMentions({ content: clip(content, 2000), ...(ephemeral ? { flags: 64 } : {}) });
}

export function helpMessage(): MessagePayload {
  return textMessage([
    `**${BOT_DISPLAY_NAME}**`,
    "你們隨口講，我負責記。",
    "`/sig 抽籤` 抽一句",
    "`/sig 抽增幅` 看這把靠什麼",
    "`/sig 抽圖` 看誰又長這樣",
    "`/sig 殿堂` 看誰講過這種話",
    "`/sig 封神榜` 看這週誰最敢講",
    "`/sig 群雄榜` 看誰練最多",
    "`/sig 段位` 看你練到哪了",
    "",
    "管理員：`/sig 設定`、`/sig 狀態`、`/sig 補文`、`/sig 撤選`、`/sig 撤圖`、`/sig 關鍵字`。",
  ].join("\n"), true);
}
