import test from 'node:test';
import assert from 'node:assert/strict';
import {rarityForVotes} from '../src/domain/rarity.ts';

test('post rarity follows cumulative vote thresholds, including a decrease after cancellation',()=>{
 const cases: Array<[number,string]> = [[0,'路人'],[1,'下頭'],[4,'下頭'],[5,'貝塔'],[9,'貝塔'],[10,'阿法'],[19,'阿法'],[20,'西格馬'],[49,'西格馬'],[50,'究極西格馬'],[1000,'究極西格馬'],[-1,'路人'],[NaN,'路人'],[Infinity,'路人']];
 for(const [votes,label] of cases) assert.equal(rarityForVotes(votes),label);
 assert.equal(rarityForVotes(49),'西格馬');
});
