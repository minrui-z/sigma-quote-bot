import type { Env } from './types.ts';

/** A deployment-only deadline remains readable when the D1 daily quota is exhausted. */
export function d1PauseUntil(env: Pick<Env, 'D1_PAUSED_UNTIL'>, now = Date.now()): number | null {
  const until = Number(env.D1_PAUSED_UNTIL);
  return Number.isFinite(until) && until > now && Number.isFinite(new Date(until).getTime()) ? until : null;
}

export function d1PauseMessage(until: number): string {
  const time = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(until));
  return `我先休息一下，${time} 回來。`;
}
