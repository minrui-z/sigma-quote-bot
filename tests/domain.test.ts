import test from 'node:test';
import assert from 'node:assert/strict';
import { dayKey, weekKey, previousWeekKey, isDailyDue } from '../src/domain/time.ts';
import { xpThreshold, levelForXp, tierForLevel, normalizeChatText, isEligibleChat, chatXpAward } from '../src/domain/xp.ts';
import { normalizeText, extractKeywords, matchesKeyword, rankKeywordMatches } from '../src/domain/keywords.ts';
import { countVotes, weeklyWinners } from '../src/domain/votes.ts';

test('Taipei date and Monday week boundaries use UTC+8, including the year boundary', () => {
  assert.equal(dayKey(Date.parse('2026-09-20T16:00:00Z')), '2026-09-21');
  assert.equal(weekKey(Date.parse('2026-09-20T15:59:59Z')), '2026-09-14');
  assert.equal(weekKey(Date.parse('2026-09-20T16:00:00Z')), '2026-09-21');
  assert.equal(previousWeekKey(Date.parse('2026-09-20T16:00:00Z')), '2026-09-14');
  assert.equal(weekKey(Date.parse('2026-01-01T00:00:00Z')), '2025-12-29');
  assert.equal(isDailyDue(Date.parse('2026-09-21T11:59:59Z')), false);
  assert.equal(isDailyDue(Date.parse('2026-09-21T12:00:00Z')), true);
  assert.equal(isDailyDue(Date.parse('2026-09-21T12:00:00Z'), '2026-09-21'), false);
});

test('XP thresholds, level boundaries, and all six tiers match the agreed progression', () => {
  assert.equal(xpThreshold(1), 0);
  assert.equal(xpThreshold(2), 50);
  assert.equal(xpThreshold(5), 500);
  assert.equal(xpThreshold(10), 2250);
  for (let level = 2; level <= 100; level++) {
    assert.equal(levelForXp(xpThreshold(level) - 1), level - 1);
    assert.equal(levelForXp(xpThreshold(level)), level);
  }
  assert.equal(tierForLevel(2).title, '初醒西格馬');
  assert.equal(tierForLevel(3).title, '自在西格馬');
  assert.equal(tierForLevel(5).title, '沉著西格馬');
  assert.equal(tierForLevel(8).title, '獨行西格馬');
  assert.equal(tierForLevel(12).title, '破框西格馬');
  assert.equal(tierForLevel(20).title, '傳說西格馬');
  assert.throws(() => levelForXp(-1), RangeError);
});

test('chat eligibility accepts single characters while excluding URLs, emoji, mentions, and commands', () => {
  assert.equal(isEligibleChat('我真的怕鬼'), true);
  assert.equal(isEligibleChat('怕鬼'), true);
  assert.equal(isEligibleChat('好'), true);
  assert.equal(isEligibleChat('A'), true);
  assert.equal(isEligibleChat('1'), true);
  assert.equal(isEligibleChat(''), false);
  assert.equal(isEligibleChat('  … 😀 '), false);
  assert.equal(isEligibleChat('https://example.com/abcdefgh'), false);
  assert.equal(isEligibleChat('<@123456789012345678> <:party:123456789012345678> 😀'), false);
  assert.equal(isEligibleChat('/sig 抽籤'), false);
  assert.equal(isEligibleChat('！help'), false);
  assert.equal(normalizeChatText(' ＳＩＧＭＡ　 男\n'), 'sigma 男');
});

test('chat awards accept repeated short content while preserving the daily ceiling', () => {
  const input = { content: '好', dailyXp: 0 };
  assert.equal(chatXpAward(input), 5);
  assert.equal(chatXpAward({ ...input, dailyXp: 5 }), 5);
  assert.equal(chatXpAward({ ...input, content: '😀' }), 0);
  assert.equal(chatXpAward({ ...input, dailyXp: 100 }), 0);
  assert.equal(chatXpAward({ ...input, dailyXp: 95 }), 5);
});

test('keyword extraction omits common words, numeric content, links, and mentions', () => {
  assert.deepEqual(extractKeywords('今天真的可以這樣。 https://example.com/ghosts <@123456789> 12345'), []);
  const keys = extractKeywords('怕鬼的人適合深夜健身，深夜健身需要勇氣。', ['大家喜歡早晨運動。']);
  assert.ok(keys.length > 0 && keys.length <= 5);
  assert.ok(keys.some((key) => key.includes('怕鬼') || key.includes('健身')));
  assert.ok(keys.every((key) => !key.includes('http') && !/^\d+$/u.test(key)));
  assert.deepEqual(extractKeywords('怕鬼，健身', [], 0), []);
  assert.equal(normalizeText('ＧＨＯＳＴ　ＣＡＴ'), 'ghost cat');
});

test('Chinese matching is phrase-based; English honors boundaries and ignores URLs', () => {
  assert.equal(matchesKeyword('我真的很怕鬼', '怕鬼'), true);
  assert.equal(matchesKeyword('ＧＨＯＳＴ!', 'ghost'), true);
  assert.equal(matchesKeyword('ghosted', 'ghost'), false);
  assert.equal(matchesKeyword('ghost_123', 'ghost'), false);
  assert.equal(matchesKeyword('https://example.com/ghost', 'ghost'), false);
  assert.equal(matchesKeyword('catfish', 'cat'), false);
  assert.equal(matchesKeyword('a cat.', 'cat'), true);
  assert.equal(matchesKeyword('abc', ''), false);
});

test('keyword matches rank by longest phrase, votes, then newest selection', () => {
  const matches = rankKeywordMatches('我怕鬼也怕黑', [
    { postId: 'a', keywords: ['怕鬼'], votes: 5, selectedAt: 100 },
    { postId: 'b', keywords: ['怕鬼也怕黑'], votes: 1, selectedAt: 1 },
    { postId: 'c', keywords: ['怕鬼'], votes: 5, selectedAt: 200 },
    { postId: 'd', keywords: ['健身'], votes: 1000, selectedAt: 1000 },
  ]);
  assert.deepEqual(matches.map((match) => match.postId), ['b', 'c', 'a']);
});

test('reaction votes exclude bots and deduplicate normal/burst per emoji without collapsing other emojis', () => {
  const result = countVotes([
    { emoji: '🔥', normal: [{ id: '1' }, { id: '2' }, { id: 'bot', bot: true }], burst: [{ id: '1' }, { id: '3' }] },
    { emoji: '⭐', normal: [{ id: '1' }] },
    { emoji: '🔥', normal: [{ id: '2' }] },
  ]);
  assert.deepEqual(result, { total: 4, voterIds: ['1', '2', '3'] });
  assert.deepEqual(weeklyWinners([{ id: 'a', votes: 0 }]), []);
  assert.deepEqual(weeklyWinners([{ id: 'a', votes: 3 }, { id: 'b', votes: 1 }, { id: 'c', votes: 3 }]).map((entry) => entry.id), ['a', 'c']);
});
