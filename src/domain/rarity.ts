/** Labels depend on the last complete cumulative reaction count. */
export function rarityForVotes(votes: number): string {
 if (!Number.isFinite(votes) || votes < 1) return '路人';
 if (votes < 5) return '下頭';
 if (votes < 10) return '貝塔';
 if (votes < 20) return '阿法';
 if (votes < 50) return '西格馬';
 return '究極西格馬';
}
