import type { DiscordRole } from './client.ts';
import type { Store } from '../store.ts';

export const ROLE_AUDIT_INTERVAL_MS = 7 * 24 * 60 * 60_000;

/** Rediscover manually removed ranks, including for members who no longer
 * gain XP. Only completed jobs are eligible, so real retries keep priority. */
export async function queueRoleAudits(store: Store, now: number): Promise<void> {
  await store.run(`UPDATE outbox SET status='pending',next_at=?,attempts=0,revision=revision+1
    WHERE id IN (SELECT id FROM outbox INDEXED BY role_audits_due
      WHERE kind='roles' AND status='sent' AND next_at<=? ORDER BY next_at,id LIMIT 2)`, [now, now]);
}

type RolePosition = Pick<DiscordRole, 'id' | 'position'>;

/** Positive when a is higher. Equal API positions use older (smaller) snowflakes.
 * https://docs.discord.com/developers/topics/permissions#role-object-role-structure
 * https://github.com/discordjs/discord.js/blob/main/packages/discord.js/src/structures/Role.js
 */
export function compareRoleHierarchy(a: RolePosition, b: RolePosition, guildId: string): number {
  if (a.id === b.id) return 0;
  if (a.id === guildId) return -1;
  if (b.id === guildId) return 1;
  if (a.position !== b.position) return a.position > b.position ? 1 : -1;
  return BigInt(a.id) < BigInt(b.id) ? 1 : -1;
}

export function highestRole(roles: readonly DiscordRole[], guildId: string): DiscordRole | undefined {
  let highest: DiscordRole | undefined;
  for (const role of roles) if (!highest || compareRoleHierarchy(role, highest, guildId) > 0) highest = role;
  return highest;
}

export function isManageableTierRole(role: DiscordRole | undefined, botHighest: DiscordRole | undefined, guildId: string): role is DiscordRole {
  return !!role && !!botHighest && role.id !== guildId && !role.managed && BigInt(role.permissions) === 0n
    && compareRoleHierarchy(role, botHighest, guildId) < 0;
}
