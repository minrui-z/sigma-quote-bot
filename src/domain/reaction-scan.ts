import type { DiscordMessage, DiscordUser } from '../discord/client.ts';

export interface ReactionScan {
  emojis: { emoji: string; key: string; burst: boolean }[];
  index: number;
  type: 0 | 1;
  after?: string;
}

export function reactionScanFor(message: Pick<DiscordMessage, 'reactions'>): ReactionScan {
  const emojis = (message.reactions ?? []).flatMap(reaction => {
    const { id, name } = reaction.emoji;
    const emoji = id ? `${name ?? '_'}:${id}` : name;
    return emoji ? [{ emoji, key: id ? `custom:${id}` : `unicode:${name}`, burst: (reaction.count_details?.burst ?? 0) > 0 }] : [];
  });
  return { emojis, index: 0, type: 0 };
}

export function nextReactionPage(state: ReactionScan, users: readonly DiscordUser[]): ReactionScan {
  if (users.length === 100) {
    const after = users[users.length - 1].id;
    if (!after || (state.after && (after.length < state.after.length || (after.length === state.after.length && after <= state.after)))) {
      throw new Error('Discord reaction pagination made no progress');
    }
    return { ...state, after };
  }
  if (state.type === 0 && state.emojis[state.index].burst) return { emojis: state.emojis, index: state.index, type: 1 };
  return { emojis: state.emojis, index: state.index + 1, type: 0 };
}
