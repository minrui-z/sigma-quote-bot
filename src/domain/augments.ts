import catalog from '../data/aram-augments.zh-TW.json';
import popularity from '../data/aram-augment-pick-rates.json';

export type AugmentRarity = 'silver' | 'gold' | 'prismatic' | 'waterworld';
export interface WeightedAugment {
  readonly id: number | null;
  readonly name: string;
  readonly rarity: AugmentRarity;
  readonly weight: number;
}
export const CUSTOM_AUGMENT_NAMES = ['海水過濾器', '電鰻發電機', '河豚製氧機', '鯊魚攪拌機'] as const;
export const RARITY_LABELS = {silver: '銀', gold: '金', prismatic: '彩', waterworld: '瘋狂水世界'} as const;
const TRANSFORM_IDS = new Set([1237, 1238, 1243]);

const weightById = new Map(popularity.augments.map(augment => [augment.id, augment.weight]));
const officialWeights = popularity.augments.map(augment => augment.weight);
if (!officialWeights.length) throw new Error('Missing augment popularity weights');
/** Server additions share the highest existing official draw weight. */
export const CUSTOM_AUGMENT_WEIGHT = Math.max(...officialWeights);

export const AUGMENT_POOL: readonly WeightedAugment[] = Object.freeze([
  ...catalog.augments.map(augment => {
    const weight = weightById.get(augment.id);
    if (!Number.isSafeInteger(weight) || weight! <= 0 || !Object.hasOwn(RARITY_LABELS, augment.rarity)) {
      throw new Error('Invalid augment catalog weight or rarity');
    }
    return Object.freeze({id: augment.id, name: augment.name, rarity: augment.rarity as AugmentRarity, weight: weight!});
  }),
  ...CUSTOM_AUGMENT_NAMES.map(name => Object.freeze({id: null, name, rarity: 'waterworld' as const, weight: CUSTOM_AUGMENT_WEIGHT})),
]);
export const AUGMENT_NAMES: readonly string[] = Object.freeze(AUGMENT_POOL.map(augment => augment.name));
export const AUGMENT_WEIGHTS: readonly number[] = Object.freeze(AUGMENT_POOL.map(augment => augment.weight));
export const AUGMENT_TOTAL_WEIGHT = AUGMENT_WEIGHTS.reduce((total,weight) => total+weight,0);
if (!Number.isSafeInteger(AUGMENT_TOTAL_WEIGHT) || AUGMENT_TOTAL_WEIGHT <= 0 || AUGMENT_TOTAL_WEIGHT > 0x1_0000_0000) {
  throw new Error('Invalid total augment weight');
}

/** Pick a uniform ticket, then assign each title exactly its measured or
 * estimated weight. Rejection sampling keeps the uint32 remainder unbiased.
 */
function drawWeighted(pool: readonly WeightedAugment[]): WeightedAugment {
  const total = pool.reduce((sum,augment) => sum+augment.weight,0);
  if (!total) throw new Error('No eligible augment results');
  const ceiling = Math.floor(0x1_0000_0000 / total) * total;
  const sample = new Uint32Array(1);
  do { crypto.getRandomValues(sample); } while (sample[0]! >= ceiling);
  let ticket = sample[0]! % total;
  for (const augment of pool) {
    if (ticket < augment.weight) return augment;
    ticket -= augment.weight;
  }
  throw new Error('Augment ticket outside pool');
}

/** Raw first draw, before resolving a transmutation. */
export function drawAugmentName(): string {
  return drawWeighted(AUGMENT_POOL).name;
}

function render(augment: WeightedAugment, transmuted = false): string {
  return `${transmuted ? '質變：' : ''}【${RARITY_LABELS[augment.rarity]}】${augment.name}`;
}

/** Replacement cards exclude transmutations so silver advances exactly to
 * gold and gold exactly to prismatic. Chaos is the explicit any-tier exception.
 */
export function drawAugmentResult(): string {
  const first = drawWeighted(AUGMENT_POOL);
  if (first.id === null || !TRANSFORM_IDS.has(first.id)) return render(first);
  const target = first.id === 1237 ? 'gold' : first.id === 1238 ? 'prismatic' : null;
  const eligible = AUGMENT_POOL.filter(augment => !TRANSFORM_IDS.has(augment.id ?? -1) && (target === null || augment.rarity === target));
  const result = drawWeighted(eligible);
  if (first.id !== 1243) return render(result,true);
  const other = drawWeighted(eligible.filter(augment => augment.name !== result.name));
  return `${render(result,true)}\n${render(other,true)}`;
}
