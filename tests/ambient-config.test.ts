import assert from 'node:assert/strict';
import test from 'node:test';
import {handleInteraction,type SigmaInteraction} from '../src/interactions.ts';
import type {DiscordClient} from '../src/discord/client.ts';
import type {Env} from '../src/types.ts';
import {createTestStore} from './helpers/d1.ts';
const NOW=Date.parse('2026-10-19T03:00:00+08:00');
function config(action:string,admin=true):SigmaInteraction{return{guild_id:'10',member:{user:{id:'20'},permissions:admin?'32':'0'},data:{name:'sig',options:[{name:'設定',options:[{name:'動作',value:action}]}]}};}
function environment(db:D1Database):Env{return{DB:db,TASKS:{async run(){}},DISCORD_GUILD_ID:'10',DISCORD_APPLICATION_ID:'30',DISCORD_BOT_TOKEN:'test',DISCORD_PUBLIC_KEY:''};}
test('ambient toggle resets only a newly enabled cycle and pauses pending jobs without removing XP',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 const env=environment(s.db);
 const discord={}as DiscordClient;
 await s.run("INSERT INTO members(user_id,xp,updated_at) VALUES('20',75,?)",[NOW]);
 await handleInteraction(config('ambient_on'),env,s,discord,NOW);
 let state=(await s.one<{count:number;next_threshold:number;enabled_at:number}>('SELECT * FROM ambient_state'))!;
 assert.equal(state.count,0);assert.equal(state.enabled_at,NOW);assert.ok(state.next_threshold>=5&&state.next_threshold<=15);
 await s.run('UPDATE ambient_state SET count=3');
 await handleInteraction(config('ambient_on'),env,s,discord,NOW+1000);
 assert.deepEqual(await s.one('SELECT count,next_threshold,enabled_at FROM ambient_state'),{count:3,next_threshold:state.next_threshold,enabled_at:NOW});
 await s.enqueue('ambient:pending','ambient','50',{postId:'unknown'},NOW);
 await s.enqueue('ambient:uncertain','ambient','50',{postId:'unknown'},NOW);
 await s.run("UPDATE outbox SET status='uncertain' WHERE id='ambient:uncertain'");
 await handleInteraction(config('ambient_off'),env,s,discord,NOW+2000);
 assert.equal((await s.settings()).ambient_enabled,'false');
 assert.deepEqual(await s.all('SELECT id,status FROM outbox ORDER BY id'),[{id:'ambient:pending',status:'cancelled'},{id:'ambient:uncertain',status:'uncertain'}]);
 await handleInteraction(config('ambient_on'),env,s,discord,NOW+3000);
 state=(await s.one('SELECT * FROM ambient_state'))!;assert.equal(state.count,0);assert.equal(state.enabled_at,NOW+3000);
 assert.deepEqual(await s.one('SELECT xp FROM members'),{xp:75});
});
test('non-admin cannot turn on ambient sharing',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());
 const env=environment(s.db);
 const r=await handleInteraction(config('ambient_on',false),env,s,{}as DiscordClient,NOW);
 assert.equal(r.flags,64);assert.match(r.content!,/管理伺服器/);assert.equal((await s.settings()).ambient_enabled,'false');
 assert.deepEqual(await s.one('SELECT count,enabled_at FROM ambient_state'),{count:0,enabled_at:0});
});
