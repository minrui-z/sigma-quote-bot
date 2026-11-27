import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {DiscordClient, type DiscordMessage} from '../src/discord/client.ts';
import {attachmentManifest,planQuoteMessages,MediaUnavailableError,type QuotePartDescriptor} from '../src/discord/media.ts';
import {dispatch} from '../src/outbox.ts';
import {handleInteraction} from '../src/interactions.ts';
import {Store} from '../src/store.ts';
import {weekKey} from '../src/domain/time.ts';
import type {Env} from '../src/types.ts';
import {createTestStore} from './helpers/d1.ts';

const NOW=Date.parse('2026-10-19T04:00:00Z');
const signed=(id:string)=>`https://cdn.discordapp.com/attachments/11/${id}/image.png?ex=fresh&hm=private-signature`;
const fetcher=(handler:(url:string,init?:RequestInit)=>Promise<Response>):typeof fetch=>handler as typeof fetch;
const msg=(id:string,extra:Partial<DiscordMessage>={}):DiscordMessage=>({id,channel_id:'11',author:{id:'99',bot:true},content:'',timestamp:new Date(NOW).toISOString(),edited_timestamp:null,...extra});

async function setup(t:TestContext,text='金句',withImage=true) {
  const store=createTestStore();t.after(()=>store.db.close());
  await store.run('INSERT INTO posts(id,author,text,url,kind,first_seen,status,channel_id,message_id,delivered_at,week) VALUES (?,?,?,?,?,?,?,?,?,?,?)',['discord:22','33',text,'https://discord.com/channels/10/11/22','quote',NOW,'posted','11','22',NOW,weekKey(NOW)]);
  await store.run('INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete) VALUES (?,?,?,?,?,?,?,?,?,?)',['discord:22','10','11','22','33','原作者',NOW-86400000,NOW,1,1]);
  if(withImage) await store.run('INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,?,?,?,?,?)',['discord:22','44','image.png','image/png',3,0]);
  const env:Env={DB:store.db,TASKS:{async run(){}},DISCORD_BOT_TOKEN:'test-secret',DISCORD_APPLICATION_ID:'99',DISCORD_PUBLIC_KEY:'',DISCORD_GUILD_ID:'10'};
  const post=(await store.post('discord:22'))!;
  const dummy=new DiscordClient('token');
  const descriptors=await planQuoteMessages(store,dummy,post);
  return {store,env,post,descriptors};
}
function original():DiscordMessage{return msg('22',{author:{id:'33'},attachments:[{id:'44',filename:'image.png',content_type:'image/png',size:3,url:signed('44')}]});}

async function quoteJob(store:ReturnType<typeof createTestStore>,id:string,descriptor:QuotePartDescriptor,extra:Record<string,unknown>={}) {
  await store.run("INSERT OR IGNORE INTO outbox(id,kind,channel_id,payload,created_at,next_at,status) VALUES ('parent:sent','weekly','11','{}',?,?,'sent')",[NOW,NOW]);
  await store.enqueue(id,'quote_part','11',{postId:'discord:22',quotePart:descriptor,parentJobId:'parent:sent',...extra},NOW);
}

test('queued multipart continuation waits for a confirmed original draw before reading or posting',async t=>{
  const {store,env,descriptors}=await setup(t);
  await store.run('INSERT INTO draw_responses(interaction_id,post_id,channel_id,requested_at,status) VALUES (?,?,?,?,?)',['parent','discord:22','11',NOW,'pending']);
  await quoteJob(store,'part:1',descriptors[0]!,{parentInteractionId:'parent',partIndex:1});
  let calls=0;
  const client=new DiscordClient('token',{fetcher:fetcher(async()=>{calls++;throw Error('pending parent must not call Discord');})});
  await dispatch(store,client,env,{bot_id:'99'},NOW);
  assert.equal(calls,0);
  assert.notEqual((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='part:1'"))?.status,'sent');
  await store.run("UPDATE draw_responses SET status='sent',message_id='100' WHERE interaction_id='parent'");
  await store.run("UPDATE outbox SET next_at=? WHERE id='part:1'",[NOW+60000]);
  const live=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
    if(url.includes('cdn.discordapp.com')) return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
    if(init?.method==='GET') return Response.json(original());
    assert.equal(init?.method,'POST');return Response.json(msg('101',{content:'金句',attachments:[{id:'144',filename:'image.png',size:3,url:signed('144')}]}));
  })});
  await dispatch(store,live,env,{bot_id:'99'},NOW+60000);
  assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='part:1'"))?.status,'sent');
});

test('every text/image output part maps to the same quote and queue rows never store signed URLs or bytes',async t=>{
  const {store,env,descriptors}=await setup(t,'甲'.repeat(2000)+'最後一句');
  assert.equal(descriptors.length,2);
  for(const [index,descriptor] of descriptors.entries())await quoteJob(store,`part:${index}`,descriptor,{partIndex:index});
  let sends=0;
  const client=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
    if(url.includes('cdn.discordapp.com'))return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
    if(init?.method==='GET')return Response.json(original());
    sends++;
    let content:string;
    if(init?.body instanceof FormData){const body=JSON.parse(String(init.body.get('payload_json')));content=body.content;assert.equal(content,'甲'.repeat(2000));}
    else content=JSON.parse(String(init?.body)).content;
    return Response.json(msg(String(100+sends),{content}));
  })});
  await dispatch(store,client,env,{bot_id:'99'},NOW);
  assert.equal(sends,2);
  assert.deepEqual(await store.all("SELECT message_id,post_id FROM post_messages WHERE message_id<>'22' ORDER BY message_id"),[{message_id:'101',post_id:'discord:22'},{message_id:'102',post_id:'discord:22'}]);
  const queued=await store.all<{payload:string}>('SELECT payload FROM outbox');
  for(const row of queued)assert.doesNotMatch(row.payload,/hm=|ex=fresh|private-signature|cdn\.discordapp|"data"\s*:/);
  assert.equal((await store.post('discord:22'))?.week,weekKey(NOW));
});

test('pure-image uncertain sends reconcile exact attachment hashes rather than any empty message',async t=>{
  const {store,env,descriptors}=await setup(t,'');
  const manifest=await attachmentManifest({files:[{filename:'image.png',contentType:'image/png',data:new Uint8Array([1,2,3])}]});
  await quoteJob(store,'part:uncertain',descriptors[0]!,{contentSnapshot:'',attachmentManifest:manifest});
  await store.run("UPDATE outbox SET status='uncertain',attempted_at=?,attempts=1 WHERE id='part:uncertain'",[NOW]);
  let sends=0;
  const client=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
    if(url.includes('/messages?'))return Response.json([
      msg('105',{attachments:[{id:'55',filename:'image.png',size:3,url:signed('55')}]}),
      msg('104',{attachments:[{id:'44',filename:'image.png',size:3,url:signed('44')}]}),
    ]);
    if(url.includes('cdn.discordapp.com'))return new Response(new Uint8Array(url.includes('/55/')?[9,9,9]:[1,2,3]),{headers:{'Content-Type':'image/png'}});
    if(init?.method==='POST'){sends++;return Response.json(msg('999'));}
    throw Error('uncertain send should reconcile from history without re-preparing');
  })});
  await dispatch(store,client,env,{bot_id:'99'},NOW+1000);
  assert.equal(sends,0);
  assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='part:uncertain'"))?.status,'uncertain');
  await dispatch(store,client,env,{bot_id:'99'},NOW+61000);
  assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='part:uncertain'"),{status:'sent',message_id:'104'});
  assert.deepEqual(await store.one("SELECT post_id FROM post_messages WHERE message_id='104'"),{post_id:'discord:22'});
});

test('a missing pure-image continuation is cancelled silently and does not fabricate a text quote',async t=>{
  const {store,env,descriptors}=await setup(t,'');
  await quoteJob(store,'part:missing',descriptors[0]!);
  let sends=0;
  const client=new DiscordClient('token',{fetcher:fetcher(async(_url,init)=>{
    if(init?.method==='POST'){sends++;throw Error('missing media must not post');}
    return new Response('',{status:404});
  })});
  await dispatch(store,client,env,{bot_id:'99'},NOW);
  assert.equal(sends,0);
  assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='part:missing'"))?.status,'cancelled');
  assert.equal((await store.all("SELECT id FROM outbox WHERE kind='notice' AND status IN ('pending','sending','uncertain')")).length,0);
});

test('retired Threads manual jobs cannot execute a source read or post old content',async t=>{
  const {store,env}=await setup(t);
  await store.enqueue('manual:retired','manual','11',{url:'https://example.org/@example_author/post/old'},NOW);
  let browserCalls=0,discordCalls=0;
  Object.assign(env,{BROWSER:{async quickAction(){browserCalls++;throw Error('Threads retired');}}});
  const client=new DiscordClient('token',{fetcher:fetcher(async()=>{discordCalls++;throw Error('no old Threads sends');})});
  await dispatch(store,client,env,{bot_id:'99',source_enabled:'false'},NOW);
  assert.equal(browserCalls,0);assert.equal(discordCalls,0);
  const state=(await store.one<{status:string}>("SELECT status FROM outbox WHERE id='manual:retired'"))?.status;
  assert.ok(state==='cancelled'||state==='suppressed');
});

test('a partially missing multi-part image quote still posts later surviving images',async t=>{
  const {store,env}=await setup(t,'');
  // Two formerly valid large images require separate durable messages.
  await store.run('UPDATE quote_media SET size=? WHERE attachment_id=?',[13*1024*1024,'44']);
  await store.run('INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,?,?,?,?,?)',['discord:22','45','surviving.png','image/png',13*1024*1024,1]);
  await store.run('INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,?,?,?)',['discord:22',weekKey(NOW),4,NOW]);
  await store.enqueue('weekly:partial','weekly','11',{postId:'discord:22'},NOW);
  let sends=0;
  const client=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
    if(url.includes('/api/')&&init?.method==='GET') return Response.json(msg('22',{author:{id:'33'},attachments:[{id:'45',filename:'surviving.png',url:signed('45'),size:3,content_type:'image/png'}]}));
    if(url.includes('cdn.discordapp.com'))return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
    sends++;assert.ok(init?.body instanceof FormData);
    const form=init.body;const body=JSON.parse(String(form.get('payload_json')));
    assert.equal(body.content,undefined);assert.equal((form.get('files[0]') as File).name,'surviving.png');
    return Response.json(msg('107',{attachments:[{id:'77',filename:'surviving.png',url:signed('77'),size:3}]}));
  })});
  await dispatch(store,client,env,{bot_id:'99'},NOW);
  assert.equal(sends,1);
  assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='weekly:partial'"),{status:'sent',message_id:'107'});
});

test('weekly multipart output durably queues and sends the remaining text after its first image part',async t=>{
  const {store,env}=await setup(t,'甲'.repeat(2000)+'後半句');
  await store.run('INSERT INTO featured(post_id,week,votes,selected_at) VALUES (?,?,?,?)',['discord:22',weekKey(NOW),4,NOW]);
  await store.enqueue('weekly:multipart','weekly','11',{postId:'discord:22'},NOW);
  let sends=0;
  const client=new DiscordClient('token',{fetcher:fetcher(async(url,init)=>{
    if(url.includes('/api/')&&init?.method==='GET')return Response.json(original());
    if(url.includes('cdn.discordapp.com'))return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
    sends++;const body=init?.body instanceof FormData?JSON.parse(String(init.body.get('payload_json'))):JSON.parse(String(init?.body));
    assert.equal(body.content,sends===1?'甲'.repeat(2000):'後半句');
    return Response.json(msg(String(110+sends),{content:body.content}));
  })});
  await dispatch(store,client,env,{bot_id:'99'},NOW);
  assert.equal(sends,1);
  const children=await store.all<{payload:string;status:string}>("SELECT payload,status FROM outbox WHERE kind='quote_part'");
  assert.equal(children.length,1);assert.equal(children[0]!.status,'pending');
  assert.equal(JSON.parse(children[0]!.payload).parentJobId,'weekly:multipart');
  await dispatch(store,client,env,{bot_id:'99'},NOW+60000);
  assert.equal(sends,2);
  assert.equal((await store.all("SELECT post_id FROM post_messages WHERE message_id IN ('111','112') AND post_id='discord:22'")).length,2);
});

test('ten vanished large image batches release a draw without exceeding bounded database or HTTP allowances',async t=>{
  const {store,env}=await setup(t,'');
  await store.run('UPDATE quote_media SET size=? WHERE post_id=?',[20*1024*1024,'discord:22']);
  for(let index=1;index<10;index++)await store.run('INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,?,?,?,?,?)',['discord:22',String(44+index),`${index}.png`,'image/png',20*1024*1024,index]);
  const bounded=new Store(store.db,32);
  // Match the HTTP handler's receipt and completed-intent checks before command dispatch.
  await bounded.one('INSERT OR IGNORE INTO interaction_receipts(id,received_at) VALUES (?,?) RETURNING id',['200',NOW]);
  await bounded.one('SELECT status FROM draw_responses WHERE interaction_id=?',['200']);
  const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async()=>new Response('',{status:404}))});
  await assert.rejects(()=>handleInteraction({id:'200',channel_id:'11',guild_id:'10',member:{user:{id:'33'}},data:{name:'sig',options:[{name:'抽籤'}]}},env,bounded,client,NOW),MediaUnavailableError);
  assert.equal((await store.all('SELECT * FROM draw_responses')).length,0);
  assert.equal((await store.all('SELECT * FROM draw_history')).length,0);
  assert.equal((await store.one<{media_missing:number}>("SELECT media_missing FROM quote_sources WHERE post_id='discord:22'"))?.media_missing,1);
  assert.equal(client.requestsUsed,10);
  assert.ok(bounded.queries<=32);assert.ok(bounded.queries+client.requestsUsed+2<=50,'allow two final webhook cleanup requests');
});

for(const ambiguous of [false,true]) test(`ten-image reconciliation makes durable bounded progress across two candidates${ambiguous?' and preserves ambiguity':''}`,async t=>{
  const {store,env,descriptors}=await setup(t,'');
  const files=Array.from({length:10},(_,index)=>({filename:`${index}.png`,contentType:'image/png',data:new Uint8Array([1,2,index])}));
  const manifest=await attachmentManifest({files});
  const candidate=(id:string,prefix:string):DiscordMessage=>msg(id,{attachments:files.map((file,index)=>({id:`${prefix}${index}`,filename:file.filename,size:3,url:signed(`${prefix}${index}`)}))});
  const first=candidate('105','550'),second=candidate('104','440');
  await quoteJob(store,'part:ten',descriptors[0]!,{contentSnapshot:'',attachmentManifest:manifest});
  await store.run("UPDATE outbox SET status='uncertain',attempted_at=?,attempts=1 WHERE id='part:ten'",[NOW]);
  let sends=0;
  const downloads:string[]=[];
  const run=async(at:number)=>{
    const client=new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(url,init)=>{
      if(url.includes('/messages?'))return Response.json([first,second]);
      if(url.includes('cdn.discordapp.com')) {
        const id=new URL(url).pathname.split('/')[3]!;downloads.push(id);
        const index=Number(id.at(-1));
        const wrong=!ambiguous&&id==='5509';
        return new Response(new Uint8Array(wrong?[9,9,9]:[1,2,index]),{headers:{'Content-Type':'image/png'}});
      }
      if(init?.method==='POST'){sends++;return Response.json(msg('999'));}
      throw Error('bounded image recovery must not reprepare its source');
    })});
    const bounded=new Store(store.db,32);
    await dispatch(bounded,client,env,{bot_id:'99'},at);
    assert.equal(client.requestsUsed,11,'one history request and ten images');
    assert.ok(bounded.queries+client.requestsUsed+1<=50);
  };
  await run(NOW+1000);
  let row=(await store.one<{status:string;payload:string}>("SELECT status,payload FROM outbox WHERE id='part:ten'"))!;
  assert.equal(row.status,'uncertain');assert.deepEqual(JSON.parse(row.payload).reconcileChecked,['105']);
  assert.equal(JSON.parse(row.payload).reconcileMatch,ambiguous?'105':undefined);
  assert.equal(sends,0);assert.deepEqual(downloads,Array.from({length:10},(_,index)=>`550${index}`));
  await run(NOW+61000);
  row=(await store.one<{status:string;payload:string}>("SELECT status,payload FROM outbox WHERE id='part:ten'"))!;
  assert.deepEqual(downloads.slice(10),Array.from({length:10},(_,index)=>`440${index}`));
  assert.equal(sends,0);
  if(ambiguous) {
    assert.equal(row.status,'uncertain');
    assert.deepEqual(JSON.parse(row.payload).reconcileChecked,['105']);
    assert.equal((await store.all("SELECT * FROM post_messages WHERE message_id IN ('104','105')")).length,0);
    assert.match((await store.one<{error:string}>("SELECT error FROM outbox WHERE id='part:ten'"))!.error,/找到多則相同訊息/);
    await store.run("UPDATE outbox SET next_at=? WHERE id='part:ten'",[NOW+121000]);
    await run(NOW+121000);
    assert.equal((await store.one<{status:string}>("SELECT status FROM outbox WHERE id='part:ten'"))!.status,'uncertain');
    assert.equal(sends,0);
  } else {
    assert.equal(row.status,'sent');assert.equal(JSON.parse(row.payload).reconcileChecked,undefined);
    assert.deepEqual(await store.one("SELECT message_id FROM outbox WHERE id='part:ten'"),{message_id:'104'});
  }
});

test('image reconciliation clears page-local checked IDs while retaining a verified match across history pages',async t=>{
  const {store,env,descriptors}=await setup(t,'');
  const manifest=await attachmentManifest({files:[{filename:'image.png',contentType:'image/png',data:new Uint8Array([1,2,3])}]});
  const found=msg('104',{attachments:[{id:'44',filename:'image.png',size:3,url:signed('44')}]});
  const page=[found,...Array.from({length:99},(_,index)=>msg(String(1000-index),{content:'unrelated',timestamp:new Date(NOW-1000-index).toISOString()}))];
  await quoteJob(store,'part:paged',descriptors[0]!,{contentSnapshot:'',attachmentManifest:manifest});
  await store.run("UPDATE outbox SET status='uncertain',attempted_at=?,attempts=1 WHERE id='part:paged'",[NOW]);
  let sends=0,downloads=0;
  const makeClient=()=>new DiscordClient('token',{maxRequests:14,fetcher:fetcher(async(url,init)=>{
    if(url.includes('/messages?'))return Response.json(new URL(url).searchParams.has('before')?[]:page);
    if(url.includes('cdn.discordapp.com')){downloads++;return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});}
    if(url.endsWith('/messages/104'))return Response.json(found);
    if(init?.method==='POST'){sends++;return Response.json(msg('999'));}
    throw Error('unexpected recovery operation');
  })});
  await dispatch(new Store(store.db,32),makeClient(),env,{bot_id:'99'},NOW+1000);
  const saved=JSON.parse((await store.one<{payload:string}>("SELECT payload FROM outbox WHERE id='part:paged'"))!.payload);
  assert.equal(saved.reconcileBefore,page.at(-1)!.id);assert.equal(saved.reconcileMatch,'104');assert.equal(saved.reconcileChecked,undefined);
  assert.equal(downloads,1);assert.equal(sends,0);
  await dispatch(new Store(store.db,32),makeClient(),env,{bot_id:'99'},NOW+61000);
  assert.deepEqual(await store.one("SELECT status,message_id FROM outbox WHERE id='part:paged'"),{status:'sent',message_id:'104'});
  assert.equal(downloads,1);assert.equal(sends,0);
});
