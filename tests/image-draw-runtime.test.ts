import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {Store,type Bind} from '../src/store.ts';
import type {DiscordClient} from '../src/discord/client.ts';
import {imageChoices,queueImageDraw} from '../src/image-draw.ts';
import {createTestStore} from './helpers/d1.ts';

/** The complete production queue/immediate-delivery/REST path in workerd, using local D1
 * and synthetic Discord responses only. Explicit notifications must never expand
 * the recipient list or send a header without its one intended image.
 */
test('native workerd image draw sends immediately without cron and never repeats its notification',async t=>{
 const NOW=Date.parse('2026-10-23T04:00:00Z'),ROLE='451';
 const IMAGE=new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA5sAAAAASUVORK5CYII=','base64'));
 const fixture=createTestStore();t.after(()=>fixture.db.close());
 const bundle=await build({stdin:{contents:`
  import {queueImageDraw} from './src/image-draw.ts';
  import {deliverImageDrawNow} from './src/outbox.ts';
  import {DiscordClient} from './src/discord/client.ts';
  import {Store} from './src/store.ts';
  export default {async fetch(request,env){try{
   const now=${NOW};const discord=new DiscordClient(env.DISCORD_BOT_TOKEN,{maxRequests:14});
   class CountedStore extends Store {unlocks=0;async unlock(name,owner){this.unlocks++;return super.unlock(name,owner);}}
   const production=new CountedStore(env.DB,32);
   const ack=await queueImageDraw(production,discord,'10','native-image-test','11','明天',now);
   await deliverImageDrawNow(production,discord,env,now,'image-draw:native-image-test');
   const productionQueries=production.queries,productionD1UpperBound=productionQueries+production.unlocks;
   const store=new Store(env.DB,32);
   return Response.json({ack,job:await store.one("SELECT status,message_id FROM outbox WHERE id='image-draw:native-image-test'"),
    unrelated:await store.one("SELECT status FROM outbox WHERE id='image-draw:unrelated'"),
    copy:await store.one("SELECT post_id,kind FROM post_messages WHERE message_id='900'"),
    drawCount:await store.one('SELECT COUNT(*) count FROM draw_history'),
    jobCount:await store.one("SELECT COUNT(*) count FROM outbox WHERE id='image-draw:native-image-test'"),
    requests:discord.requestsUsed,productionQueries,productionD1UpperBound});
  }catch(error){return Response.json({error:error.message},{status:500});}}};`,resolveDir:fileURLToPath(new URL('../',import.meta.url)),sourcefile:'image-draw-native.ts',loader:'ts'},bundle:true,platform:'browser',format:'esm',target:'es2023',write:false});
 const calls:string[]=[];let sends=0;
 const worker=new Miniflare({...convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0]!.text,compatibilityDate:'2026-09-21',cf:false,d1Databases:['DB'],bindings:{DISCORD_BOT_TOKEN:'synthetic-image-token',DISCORD_APPLICATION_ID:'99',DISCORD_GUILD_ID:'10',DISCORD_PUBLIC_KEY:''},outboundService:async request=>{
  const url=new URL(request.url);calls.push(`${request.method} ${url.hostname}${url.pathname}`);
  if(url.hostname==='cdn.discordapp.com'){
   assert.equal(request.method,'GET');assert.equal(url.pathname,'/attachments/11/44/one.png');assert.equal(request.headers.has('Authorization'),false);
   return new Response(IMAGE,{headers:{'Content-Type':'image/png','Content-Length':String(IMAGE.byteLength)}});
  }
  assert.equal(url.hostname,'discord.com');assert.equal(request.headers.get('Authorization'),'Bot synthetic-image-token');
  if(request.method==='GET'&&url.pathname==='/api/v10/guilds/10/roles')return Response.json([{id:ROLE,name:'馬鈴薯',position:1,permissions:'0',managed:false}]);
  if(request.method==='GET'&&url.pathname==='/api/v10/guilds/10/members'){
   assert.equal(url.searchParams.get('limit'),'1000');return Response.json([{user:{id:'1001',username:'synthetic-human',bot:false},roles:[ROLE]},{user:{id:'1002',username:'synthetic-bot',bot:true},roles:[ROLE]}]);
  }
  if(request.method==='GET'&&url.pathname==='/api/v10/guilds/10/members/1001')return Response.json({user:{id:'1001',bot:false},roles:[ROLE]});
  if(request.method==='GET'&&url.pathname==='/api/v10/channels/11/messages/22')return Response.json({id:'22',channel_id:'11',author:{id:'33'},content:'this original quote must never replace the image-draw header',timestamp:new Date(NOW).toISOString(),edited_timestamp:null,attachments:[{id:'44',filename:'one.png',content_type:'image/png',size:IMAGE.byteLength,url:'https://cdn.discordapp.com/attachments/11/44/one.png?ex=fresh&hm=synthetic'}]});
  assert.equal(request.method,'POST');assert.equal(url.pathname,'/api/v10/channels/11/messages');sends++;
  assert.match(request.headers.get('Content-Type')??'',/^multipart\/form-data; boundary=/);
  const form=await request.formData(),payload=JSON.parse(String(form.get('payload_json')));
  assert.deepEqual([...form.keys()].sort(),['files[0]','payload_json']);
  assert.equal(payload.content,'<@1001>的明天belike:');assert.deepEqual(payload.allowed_mentions,{parse:[],users:['1001'],replied_user:false});
  assert.deepEqual(payload.attachments,[{id:0,filename:'one.png'}]);assert.equal(payload.embeds,undefined);assert.equal(payload.message_reference,undefined);assert.equal(payload.enforce_nonce,true);
  for(const field of ['notifyUserId','postId','files','sourceAttachmentIds','quoteParts','quotePart','targetUserId','roleId','memberSpecified','period','attachmentId','imageUrl'])assert.equal(payload[field],undefined,`${field} must remain internal`);
  const file=form.get('files[0]') as File;assert.equal(file.name,'one.png');assert.equal(file.type,'image/png');assert.deepEqual(new Uint8Array(await file.arrayBuffer()),IMAGE);
  return Response.json({id:'900',channel_id:'11',author:{id:'99',bot:true},content:payload.content,timestamp:new Date(NOW).toISOString(),edited_timestamp:null,nonce:payload.nonce,attachments:[{id:'144',filename:'one.png',content_type:'image/png',size:IMAGE.byteLength,url:'https://cdn.discordapp.com/attachments/11/144/one.png'}]});
 }}),telemetry:{enabled:false}});
 t.after(()=>worker.dispose());
 const db=await worker.getD1Database('DB'),schema=await fixture.all<{sql:string}>(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name`);
 await db.batch(schema.map(row=>db.prepare(row.sql)));
 const store=new Store(db as unknown as D1Database,1000);
 await store.batch([
  ["INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES ('discord:22','33','private-source-text','https://discord.com/channels/10/11/22','quote',?,'posted')",[NOW]],
  [`INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete) VALUES ('discord:22','10','11','22','33','synthetic-author',?,?,0,1)`,[NOW,NOW]],
  ["INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES ('discord:22','44','one.png','image/png',?,0)",[IMAGE.byteLength]],
  ["INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES ('discord:22','45','reserved.png','image/png',?,1)",[IMAGE.byteLength]],
  ["INSERT INTO outbox(id,kind,channel_id,payload,created_at,next_at) VALUES ('image-draw:unrelated','image_draw','11',?,?,?)",[JSON.stringify({postId:'discord:22',targetUserId:'1001',roleId:ROLE,memberSpecified:false,period:'明天',attachmentId:'45',quotePart:{version:1,postId:'discord:22',content:'<@1001>的明天belike:',sourceAttachmentIds:['45'],attachments:[{attachmentId:'45',filename:'reserved.png',contentType:'image/png',size:IMAGE.byteLength}]}}),NOW-60000,NOW-60000]],
 ]);
 assert.equal((await store.all('SELECT * FROM featured')).length,0);
 const first=await worker.dispatchFetch('https://local.test/'),result=await first.json() as {ack:{flags:number};job:unknown;unrelated:unknown;copy:unknown;drawCount:unknown;jobCount:unknown;requests:number;productionQueries:number;productionD1UpperBound:number};
 assert.equal(first.status,200,JSON.stringify(result));assert.equal(result.ack.flags,64);
 assert.deepEqual(result.job,{status:'sent',message_id:'900'});assert.deepEqual(result.copy,{post_id:'discord:22',kind:'image_draw'});assert.deepEqual(result.drawCount,{count:0});assert.deepEqual(result.jobCount,{count:1});assert.equal(result.requests,6);assert.equal(sends,1);
 assert.deepEqual(result.unrelated,{status:'pending'});assert.ok(result.productionQueries<=32);assert.ok(result.requests<=14);assert.ok(result.productionD1UpperBound+result.requests<=50,JSON.stringify(result));
 t.diagnostic(`Immediate delivery budget: ${result.productionQueries} counted D1 statements, ${result.productionD1UpperBound} including lock release, ${result.requests} REST/CDN requests.`);
 assert.deepEqual(calls,['GET discord.com/api/v10/guilds/10/roles','GET discord.com/api/v10/guilds/10/members','GET discord.com/api/v10/guilds/10/members/1001','GET discord.com/api/v10/channels/11/messages/22','GET cdn.discordapp.com/attachments/11/44/one.png','POST discord.com/api/v10/channels/11/messages']);
 const second=await worker.dispatchFetch('https://local.test/'),replay=await second.json() as typeof result;assert.equal(second.status,200,JSON.stringify(replay));assert.equal(replay.requests,0);assert.deepEqual(replay.jobCount,{count:1});assert.deepEqual(replay.unrelated,{status:'pending'});assert.ok(replay.productionD1UpperBound+replay.requests<=50);assert.equal(sends,1);assert.equal(calls.length,6);
 assert.equal((await store.all('SELECT * FROM xp_events')).length,0);

 await t.test('a successful draw reads the candidate pool only for the atomic reservation',async t=>{
  await store.run(`WITH RECURSIVE ids(i) AS (VALUES(1000) UNION ALL SELECT i+1 FROM ids WHERE i<1255)
   INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position)
   SELECT 'discord:22',CAST(i AS TEXT),'image.png','image/png',3,i FROM ids`);
  const interaction='measure-pool',id=`image-draw:${interaction}`;
  const before=await store.run(`${imageChoices}
   SELECT (SELECT COUNT(*) FROM pool) AS total,(SELECT COUNT(*) FROM available) AS available`,['10',id]);
  class MeasuredStore extends Store {
   rows:number[]=[];
   override async one<T>(sql:string,args:Bind[]=[]):Promise<T|null>{
    this.count();const result=await this.statement(sql,args).all<T>();
    this.rows.push(result.meta.rows_read);return result.results[0]??null;
   }
  }
  const measured=new MeasuredStore(store.db);
  const discord={async getMember(){return {user:{id:'1001'},roles:[]};}} as unknown as DiscordClient;
  const result=await queueImageDraw(measured,discord,'10',interaction,'11','明天',NOW,'1001');
  assert.equal(result.content,'好，等我一下。');
  assert.equal(measured.rows.length,2,'one replay lookup and one reservation');
  assert.ok(measured.rows[0]!<=1,'the replay lookup must not scan the pool');
  assert.ok(measured.rows[1]!>=256);
  const savedRows=before.meta.rows_read,currentRows=measured.rows[0]!+measured.rows[1]!;
  assert.ok(savedRows>=256);
  t.diagnostic(`258 attachments, D1 rows read per successful reservation: ${savedRows+currentRows} with the old pre-check, ${currentRows} now.`);
 });
});
