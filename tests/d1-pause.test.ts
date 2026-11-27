import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {handleRequest} from '../src/http.ts';
import {runTask} from '../src/tasks.ts';
import {d1PauseUntil,d1PauseMessage} from '../src/pause.ts';
import type {Env,TaskKind} from '../src/types.ts';
import {createTestDb} from './helpers/d1.ts';

const NOW=Date.parse('2026-10-18T23:00:00Z');
const UNTIL=Date.parse('2026-10-19T00:00:00Z');
function forbiddenDb(calls:{db:number}):D1Database{return new Proxy({}, {get(){calls.db++;throw Error('Paused work touched D1');}}) as D1Database;}
function environment(db:D1Database,pause?:string):Env{return{DB:db,D1_PAUSED_UNTIL:pause,DISCORD_BOT_TOKEN:'synthetic-token',DISCORD_APPLICATION_ID:'10',DISCORD_GUILD_ID:'20',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){throw Error('Unexpected task RPC');}}};}
async function signedSetup(){
 const calls={db:0},pending:Promise<unknown>[]=[],keys=await crypto.subtle.generateKey({name:'Ed25519'},true,['sign','verify']) as CryptoKeyPair;
 const env=environment(forbiddenDb(calls),String(UNTIL));env.DISCORD_PUBLIC_KEY=Buffer.from(await crypto.subtle.exportKey('raw',keys.publicKey)).toString('hex');
 const ctx={waitUntil(promise:Promise<unknown>){pending.push(promise);}};
 const command=(id='100')=>({id,type:2,application_id:'10',guild_id:'20',channel_id:'50',token:'synthetic-interaction',member:{user:{id:'30'}},data:{name:'sig',options:[{name:'說明'}]}});
 const signed=async(payload:unknown,timestampMs=NOW)=>{const raw=JSON.stringify(payload),timestamp=String(Math.floor(timestampMs/1000));const signature=Buffer.from(await crypto.subtle.sign('Ed25519',keys.privateKey,new TextEncoder().encode(timestamp+raw))).toString('hex');return new Request('https://local.test/interactions',{method:'POST',body:raw,headers:{'Content-Type':'application/json','X-Signature-Ed25519':signature,'X-Signature-Timestamp':timestamp}});};
 return{calls,pending,env,ctx,command,signed};
}

test('one-time D1 pause deadlines expire exactly and invalid values cannot disable service',()=>{
 assert.equal(d1PauseUntil({D1_PAUSED_UNTIL:String(UNTIL)},NOW),UNTIL);
 for(const value of [undefined,'','bad','Infinity','NaN','1e308',String(NOW),String(NOW-1)])assert.equal(d1PauseUntil({D1_PAUSED_UNTIL:value},NOW),null);
 assert.equal(d1PauseMessage(UNTIL),'我先休息一下，08:00 回來。');
 assert.equal(d1PauseMessage(Date.parse('2026-10-19T00:31:00Z')),'我先休息一下，08:31 回來。');
 assert.equal(d1PauseMessage(Date.parse('2026-10-19T16:00:00Z')),'我先休息一下，00:00 回來。');
});

test('paused task entrypoints perform no D1 lock, query or RPC for any task kind',async()=>{
 const calls={db:0,rpc:0},env=environment(forbiddenDb(calls),String(UNTIL));env.TASKS={async run(){calls.rpc++;}};
 const kinds:TaskKind[]=['quote_scan','quote_collect','chat','votes','curate','outbox','maintenance'];
 for(const kind of kinds)await runTask(kind,env,NOW,'50');
 assert.deepEqual(calls,{db:0,rpc:0});
});

test('paused HTTP health remains public and request signature validation still rejects unsigned or stale input',async()=>{
 const {calls,pending,env,ctx,signed}=await signedSetup();
 const health=await handleRequest(new Request('https://local.test/health'),env,ctx,NOW);assert.equal(health.status,200);assert.deepEqual(await health.json(),{service:'陳秉均(機器人世界線)',ok:true});
 const unsigned=new Request('https://local.test/interactions',{method:'POST',body:JSON.stringify({type:1})});assert.equal((await handleRequest(unsigned,env,ctx,NOW)).status,401);
 assert.equal((await handleRequest(await signed({type:1},NOW-301000),env,ctx,NOW)).status,401);
 assert.deepEqual(await(await handleRequest(await signed({type:1}),env,ctx,NOW)).json(),{type:1});
 assert.equal(calls.db,0);assert.equal(pending.length,0);
});

test('a valid paused sig command responds privately with its Taiwan resume time and queues no work',async()=>{
 const {calls,pending,env,ctx,signed,command}=await signedSetup();
 const response=await handleRequest(await signed(command()),env,ctx,NOW);assert.equal(response.status,200);
 assert.deepEqual(await response.json(),{type:4,data:{content:'我先休息一下，08:00 回來。',flags:64,allowed_mentions:{parse:[],replied_user:false}}});
 assert.equal(calls.db,0);assert.equal(pending.length,0);
});

test('expired and invalid pause values allow normal signed HTTP commands to access D1 and finish their deferred reply',async t=>{
 const {env,ctx,pending,signed,command}=await signedSetup(),db=createTestDb();t.after(()=>db.close());env.DB=db;
 const originalFetch=globalThis.fetch;let edits=0;
 globalThis.fetch=async(_input,init)=>{assert.equal(init?.method,'PATCH');edits++;return Response.json({id:'999'});};
 try{
  for(const [index,value]of [String(NOW-1),String(NOW),'bad','Infinity','1e308'].entries()){
   env.D1_PAUSED_UNTIL=value;const response=await handleRequest(await signed(command(String(100+index))),env,ctx,NOW);
   assert.deepEqual(await response.json(),{type:5,data:{flags:64,allowed_mentions:{parse:[],replied_user:false}}});
   await Promise.all(pending);
  }
  assert.equal(edits,5);assert.equal((await db.prepare('SELECT COUNT(*) total FROM interaction_receipts').first<{total:number}>())!.total,5);
 }finally{globalThis.fetch=originalFetch;}
});

test('expired and invalid task pauses resume normal database work and release the task lock',async t=>{
 const db=createTestDb();t.after(()=>db.close());const env=environment(db);
 db.sqlite.exec(`CREATE TEMP TABLE released(at INTEGER);
   CREATE TEMP TRIGGER vote_unlock AFTER UPDATE ON locks WHEN NEW.name='task:votes' AND NEW.owner=''
   BEGIN INSERT INTO released VALUES(OLD.until_ms); END;`);
 for(const [index,value]of [String(NOW-1),String(NOW),'bad','Infinity','1e308'].entries()){
  env.D1_PAUSED_UNTIL=value;await runTask('votes',env,NOW+index*60000);
 }
 assert.equal(db.sqlite.prepare('SELECT COUNT(*) total FROM released').get()!.total,5);
 assert.equal(await db.prepare('SELECT id FROM vote_runs').first(),null);
 assert.equal((await db.prepare("SELECT COUNT(*) total FROM locks WHERE owner<>''").first<{total:number}>())!.total,0);
});

test('actual workerd scheduled handler pauses before all D1 discovery and task RPC, then resumes after expiry',async t=>{
 const bundle=await build({stdin:{contents:`import worker from './src/index.ts';
  export default {async fetch(request,env){
   const calls={db:0,rpc:[],pending:0};const pending=[];
   const until=new URL(request.url).searchParams.get('until');
   await worker.scheduled({}, {...env,D1_PAUSED_UNTIL:until??undefined,
    DB:{prepare(){calls.db++;return{async all(){return{results:[]};}};}},
    TASKS:{async run(kind){calls.rpc.push(kind);}}},
    {waitUntil(promise){calls.pending++;pending.push(promise);}});
   await Promise.all(pending);return Response.json(calls);
  }};`,resolveDir:fileURLToPath(new URL('../',import.meta.url)),sourcefile:'d1-pause-scheduled-runtime.ts',loader:'ts'},bundle:true,platform:'browser',format:'esm',target:'es2023',write:false,external:['cloudflare:workers']});
 const worker=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-09-21',cf:false,bindings:{DISCORD_BOT_TOKEN:'synthetic-token',DISCORD_GUILD_ID:'20'},outboundService:async()=>{throw Error('scheduler should not call external HTTP');}}));
 t.after(()=>worker.dispose());
 const paused=await worker.dispatchFetch(`https://local.test/?until=${Date.now()+3600000}`);assert.equal(paused.status,200);assert.deepEqual(await paused.json(),{db:0,rpc:[],pending:0});
 for(const value of ['0','bad','Infinity','1e308']){
  const response=await worker.dispatchFetch(`https://local.test/?until=${value}`);assert.equal(response.status,200);
  const calls=await response.json() as {db:number;rpc:string[];pending:number};assert.equal(calls.db,1);assert.equal(calls.pending,1);
  for(const kind of ['quote_scan','quote_collect','votes','curate','outbox'])assert.ok(calls.rpc.includes(kind));
 }
});
