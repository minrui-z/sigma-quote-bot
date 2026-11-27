import assert from 'node:assert/strict';
import test from 'node:test';
import catalog from '../src/data/aram-augments.zh-TW.json';
import popularity from '../src/data/aram-augment-pick-rates.json';
import { AUGMENT_NAMES, AUGMENT_POOL, AUGMENT_WEIGHTS, AUGMENT_TOTAL_WEIGHT, CUSTOM_AUGMENT_NAMES, CUSTOM_AUGMENT_WEIGHT, drawAugmentName, drawAugmentResult, type WeightedAugment } from '../src/domain/augments.ts';

function randomValues(values: number[], action: () => void): number {
  const previous = Object.getOwnPropertyDescriptor(crypto, 'getRandomValues');
  let used = 0;
  Object.defineProperty(crypto, 'getRandomValues', { configurable: true, value: (buffer: Uint32Array) => {
    assert.equal(buffer.length, 1);
    assert.ok(used < values.length, 'unexpected extra draw');
    buffer[0] = values[used++]!;
    return buffer;
  }});
  try { action(); return used; }
  finally {
    if (previous) Object.defineProperty(crypto, 'getRandomValues', previous);
    else delete (crypto as unknown as Record<string, unknown>).getRandomValues;
  }
}
function ticket(pool: readonly WeightedAugment[], name: string): number {
  const index=pool.findIndex(augment=>augment.name===name);assert.ok(index>=0,name);
  return pool.slice(0,index).reduce((sum,augment)=>sum+augment.weight,0);
}
const replacements=AUGMENT_POOL.filter(augment=>![1237,1238,1243].includes(augment.id??-1));

test('the complete Taiwan catalog remains authoritative for names and rarity, with all four custom titles in their own waterworld tier', () => {
  assert.equal(catalog.locale, 'zh_TW');assert.equal(catalog.gameMode, 'ARAM Mayhem');assert.equal(catalog.patch, '26.22');
  assert.equal(catalog.augments.length, 239);assert.equal(catalog.availableNameCount,catalog.augments.length);
  assert.equal(catalog.clientMode,'KIWI');assert.equal(catalog.clientModeEntryCount,catalog.augments.length+catalog.excluded.length);
  assert.deepEqual(catalog.excluded.map(augment=>augment.id).sort((a,b)=>a-b),[1343,2109,3176]);
  assert.equal(catalog.augments.some(augment=>catalog.excluded.some(excluded=>excluded.id===augment.id)),false);
  for(const added of ['崛起','一片歌手'])assert.ok(catalog.augments.some(augment=>augment.name===added));
  assert.equal(new Set(catalog.augments.map(augment=>augment.id)).size,catalog.augments.length);
  for(const augment of catalog.augments){assert.equal(augment.name,augment.name.trim());assert.ok(augment.name.length>0);assert.doesNotMatch(augment.name,/[<>\r\n]/u);}
  assert.deepEqual([...CUSTOM_AUGMENT_NAMES],['海水過濾器','電鰻發電機','河豚製氧機','鯊魚攪拌機']);
  assert.deepEqual(AUGMENT_NAMES,[...catalog.augments.map(augment=>augment.name),...CUSTOM_AUGMENT_NAMES]);
  assert.equal(new Set(AUGMENT_NAMES).size,243);assert.equal(AUGMENT_NAMES.length,243);assert.ok(Object.isFrozen(AUGMENT_NAMES));
  for(const augment of AUGMENT_POOL){const source=catalog.augments.find(original=>original.id===augment.id);assert.equal(augment.rarity,source?.rarity??'waterworld');}
});

test('published popularity values and explicit same-rarity estimates cover every current ID without pretending to be Taiwan statistics',()=>{
  assert.equal(popularity.statisticsPatch,'26.21');assert.equal(popularity.catalogPatch,'26.22');assert.equal(popularity.statisticsDate,'2026-11-03');
  assert.equal(popularity.source.license,'CC BY 4.0');assert.match(popularity.source.dataUrl,/^https:\/\/arammayhem\.com\/data\//u);
  assert.equal(popularity.augments.length,239);assert.equal(new Set(popularity.augments.map(augment=>augment.id)).size,239);
  const observed=popularity.augments.filter(augment=>augment.basis==='observed');
  const fallback=popularity.augments.filter(augment=>augment.basis==='rarity-median');
  assert.equal(observed.length,204);assert.equal(fallback.length,35);
  for(const augment of popularity.augments){assert.ok(catalog.augments.some(original=>original.id===augment.id));assert.ok(Number.isSafeInteger(augment.weight)&&augment.weight>0);}
  for(const augment of observed){assert.equal(augment.weight,Math.round(augment.pickRate!*popularity.weightScale));assert.ok(augment.pickRate!>0&&augment.pickRate!<=100);}
  for(const augment of fallback){const rarity=catalog.augments.find(original=>original.id===augment.id)!.rarity as keyof typeof popularity.fallbackPolicy.byRarity;assert.equal(augment.pickRate,null);assert.equal(augment.weight,popularity.fallbackPolicy.byRarity[rarity].weight);}
  const maximum=Math.max(...popularity.augments.map(augment=>augment.weight));
  assert.equal(CUSTOM_AUGMENT_WEIGHT,maximum);assert.equal(CUSTOM_AUGMENT_WEIGHT,7502);
  assert.equal(popularity.customWeightReference.method,'maximum-official-weight');
  assert.equal(popularity.customWeightReference.weight,CUSTOM_AUGMENT_WEIGHT);
  for(const name of CUSTOM_AUGMENT_NAMES)assert.equal(AUGMENT_POOL.find(augment=>augment.name===name)!.weight,CUSTOM_AUGMENT_WEIGHT);
  assert.equal(AUGMENT_TOTAL_WEIGHT,AUGMENT_WEIGHTS.reduce((sum,weight)=>sum+weight,0));assert.equal(AUGMENT_TOTAL_WEIGHT,443219);
});

test('each title owns exactly its weighted interval, including the first and last ticket of every entry',()=>{
  let position=0;
  for(const augment of AUGMENT_POOL){randomValues([position,position+augment.weight-1],()=>{assert.equal(drawAugmentName(),augment.name);assert.equal(drawAugmentName(),augment.name);});position+=augment.weight;}
  assert.equal(position,AUGMENT_TOTAL_WEIGHT);
  assert.ok(Math.max(...AUGMENT_WEIGHTS)>Math.min(...AUGMENT_WEIGHTS));
});

test('a uint32 remainder is retried before choosing the final weighted ticket',()=>{
  assert.ok(0x1_0000_0000%AUGMENT_TOTAL_WEIGHT>0);
  const used=randomValues([0xffff_ffff,AUGMENT_TOTAL_WEIGHT-1],()=>assert.equal(drawAugmentName(),'鯊魚攪拌機'));
  assert.equal(used,2);
});

test('normal results show the authoritative silver, gold or prismatic label and every custom result has the waterworld label',()=>{
  for(const [rarity,label]of [['silver','銀'],['gold','金'],['prismatic','彩']] as const){
    const augment=replacements.find(entry=>entry.rarity===rarity)!;
    randomValues([ticket(AUGMENT_POOL,augment.name)],()=>assert.equal(drawAugmentResult(),`【${label}】${augment.name}`));
  }
  for(const name of CUSTOM_AUGMENT_NAMES)randomValues([ticket(AUGMENT_POOL,name)],()=>assert.equal(drawAugmentResult(),`【瘋狂水世界】${name}`));
});

for(const [transform,target,label]of [['質變：金級','gold','金'],['質變：稜鏡','prismatic','彩']] as const){
  test(`${transform} automatically yields exactly one next-tier result with a transmutation prefix`,()=>{
    const eligible=replacements.filter(augment=>augment.rarity===target);
    for(const result of [eligible[0]!,eligible.at(-1)!]){
      const used=randomValues([ticket(AUGMENT_POOL,transform),ticket(eligible,result.name)],()=>assert.equal(drawAugmentResult(),`質變：【${label}】${result.name}`));
      assert.equal(used,2);
    }
  });
}

test('chaos transmutation produces two distinct unrestricted-tier weighted results, not only higher-tier cards',()=>{
  const silver=replacements.find(augment=>augment.rarity==='silver')!;
  const waterworld=replacements.find(augment=>augment.name==='鯊魚攪拌機')!;
  const afterFirst=replacements.filter(augment=>augment.name!==silver.name);
  const used=randomValues([ticket(AUGMENT_POOL,'質變：大混亂'),ticket(replacements,silver.name),ticket(afterFirst,waterworld.name)],()=>{
    assert.equal(drawAugmentResult(),`質變：【銀】${silver.name}\n質變：【瘋狂水世界】鯊魚攪拌機`);
  });
  assert.equal(used,3);
});

test('chaos second draw removes the first card and transmutations do not chain or produce duplicate results',()=>{
  const first=replacements[0]!,second=replacements[1]!;
  const used=randomValues([ticket(AUGMENT_POOL,'質變：大混亂'),0,0],()=>{
    const result=drawAugmentResult();
    assert.equal(result,`質變：【彩】${first.name}\n質變：【金】${second.name}`);
    assert.equal(result.split('\n').length,2);
    assert.equal(/質變：.*質變：/u.test(result),false);
  });
  assert.equal(used,3);
});


test('ordinary transmutation cannot upgrade into waterworld even at the end of its next-tier ticket range',()=>{
  for(const [name,rarity,label]of [['質變：金級','gold','金'],['質變：稜鏡','prismatic','彩']] as const){
    const eligible=replacements.filter(augment=>augment.rarity===rarity);
    assert.ok(eligible.length>0);assert.ok(eligible.every(augment=>augment.id!==null));
    const total=eligible.reduce((sum,augment)=>sum+augment.weight,0);
    randomValues([ticket(AUGMENT_POOL,name),total],()=>assert.equal(drawAugmentResult(),`質變：【${label}】${eligible[0]!.name}`));
  }
});
