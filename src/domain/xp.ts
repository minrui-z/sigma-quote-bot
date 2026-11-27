export const SIGMA_TIERS = [
  { index: 0, minLevel: 1, title: '初醒西格馬' },
  { index: 1, minLevel: 3, title: '自在西格馬' },
  { index: 2, minLevel: 5, title: '沉著西格馬' },
  { index: 3, minLevel: 8, title: '獨行西格馬' },
  { index: 4, minLevel: 12, title: '破框西格馬' },
  { index: 5, minLevel: 20, title: '傳說西格馬' },
] as const;

export type SigmaTier = (typeof SIGMA_TIERS)[number];

export function xpThreshold(level: number): number {
  if (!Number.isSafeInteger(level) || level < 1) throw new RangeError('Level must be a positive integer');
  return 25 * level * (level - 1);
}

export function levelForXp(xp: number): number {
  if (!Number.isFinite(xp) || xp < 0) throw new RangeError('XP must be non-negative');
  return Math.max(1, Math.floor((1 + Math.sqrt(1 + (4 * xp) / 25)) / 2));
}

export function tierForLevel(level: number): SigmaTier {
  if (!Number.isFinite(level) || level < 1) throw new RangeError('Level must be positive');
  return [...SIGMA_TIERS].reverse().find((tier) => level >= tier.minLevel)!;
}

/** Normalize visible text before checking message and command eligibility. */
export function normalizeChatText(content: string): string {
  return content.normalize('NFKC').toLowerCase().replace(/[\u200B-\u200D\uFEFF]/gu, '').replace(/\s+/gu, ' ').trim();
}

export function isEligibleChat(content: string): boolean {
  const normalized = normalizeChatText(content);
  if (/^[!/]/u.test(normalized)) return false;
  const meaningful = normalized
    .replace(/https?:\/\/\S+|www\.\S+/giu, '')
    .replace(/<(?:(?:@!?|@&|#)\d+|a?:\w+:\d+)>/gu, '');
  return /[\p{Script=Han}\p{Script=Latin}\p{Number}]/u.test(meaningful);
}

export interface ChatXpInput {
  content: string;
  dailyXp: number;
}

/** Persistence must atomically reserve a message ID and the returned award. */
export function chatXpAward(input: ChatXpInput): number {
  if (!isEligibleChat(input.content) || input.dailyXp >= 100) return 0;
  return Math.max(0, Math.min(5, 100 - input.dailyXp));
}
