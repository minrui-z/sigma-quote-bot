export interface ReactionUser { id: string; bot?: boolean }
export interface ReactionUsers {
  emoji: string;
  normal: readonly ReactionUser[];
  burst?: readonly ReactionUser[];
}

/** A member gets one vote per emoji, whether normal, burst, or both. */
export function countVotes(reactions: readonly ReactionUsers[]): { total: number; voterIds: string[] } {
  const perEmoji = new Map<string, Set<string>>();
  for (const reaction of reactions) {
    const members = perEmoji.get(reaction.emoji) ?? new Set<string>();
    for (const user of [...reaction.normal, ...(reaction.burst ?? [])]) {
      if (!user.bot) members.add(user.id);
    }
    perEmoji.set(reaction.emoji, members);
  }
  const voterIds = new Set<string>();
  let total = 0;
  for (const members of perEmoji.values()) {
    total += members.size;
    for (const id of members) voterIds.add(id);
  }
  return { total, voterIds: [...voterIds].sort() };
}

export function weeklyWinners<T extends { id: string; votes: number }>(entries: readonly T[]): T[] {
  const highest = entries.reduce((max, entry) => Math.max(max, entry.votes), 0);
  return highest > 0 ? entries.filter((entry) => entry.votes === highest) : [];
}
