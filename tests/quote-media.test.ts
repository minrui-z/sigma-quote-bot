import assert from 'node:assert/strict';
import test from 'node:test';
import { AttachmentUnavailableError, DiscordClient, DiscordError, MAX_ATTACHMENT_BYTES, type DiscordMessage, type MessageFile } from '../src/discord/client.ts';
import { attachmentManifest, matchesAttachmentManifest, MediaUnavailableError, planQuoteMessages, prepareQuotePart, prepareQuoteMessages, splitQuoteText } from '../src/discord/media.ts';
import { createTestStore } from './helpers/d1.ts';

const imageUrl = (id: string, suffix = 'fresh') => `https://cdn.discordapp.com/attachments/11/${id}/image.png?ex=${suffix}&hm=private-signature`;
const asFetch = (handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch => handler as typeof fetch;
const message = (attachments: DiscordMessage['attachments'] = []): DiscordMessage => ({ id:'22',channel_id:'11',author:{id:'33'},content:'new edit is not the quote',timestamp:'2026-10-19T01:00:00Z',edited_timestamp:null,attachments });
const file = (name = 'image.png', bytes = new Uint8Array([1,2,3])): MessageFile => ({ filename:name,data:bytes,contentType:'image/png' });

async function fixture(text: string, images: Array<{ id: string; filename?: string; size?: number; contentType?: string }> = []) {
  const store = createTestStore();
  await store.run('INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES (?,?,?,?,?,?,?)',['discord:22','33',text,'https://discord.com/channels/10/11/22','quote',1,'delivered']);
  await store.run('INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical) VALUES (?,?,?,?,?,?,?,?,?)',['discord:22','10','11','22','33','name',1,2,1]);
  for (const [index, image] of images.entries()) await store.run('INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,?,?,?,?,?)',['discord:22',image.id,image.filename ?? 'image.png',image.contentType ?? 'image/png',image.size ?? 3,index]);
  return { store, post:(await store.post('discord:22'))! };
}

test('quote media refreshes signed URLs and uploads real attachments without metadata or mentions', async () => {
  const {store,post} = await fixture('**原句** @everyone <@33>',[{id:'44',filename:'live.gif',contentType:'image/gif'}]);
  const calls:string[]=[];
  const client=new DiscordClient('never-send-this-to-CDN',{fetcher:asFetch(async(url,init)=>{
    calls.push(url);
    if(url.includes('/api/')) {
      assert.equal(new Headers(init?.headers).get('Authorization'),'Bot never-send-this-to-CDN');
      if(init?.method==='GET') return Response.json(message([{id:'44',filename:'renamed.gif',url:imageUrl('44'),content_type:'image/gif',size:3}]));
      assert.ok(init?.body instanceof FormData);
      const form=init.body;
      const body=JSON.parse(String(form.get('payload_json')));
      assert.equal(body.content,post.text);
      assert.deepEqual(body.allowed_mentions,{parse:[],replied_user:false});
      assert.deepEqual(body.attachments,[{id:0,filename:'live.gif'}]);
      assert.equal(body.postId,undefined);assert.equal(body.files,undefined);assert.equal(body.imageUrl,undefined);assert.equal(body.embeds,undefined);
      assert.equal(body.message_reference.message_id,'99');
      const uploaded=form.get('files[0]') as File;
      assert.equal(uploaded.name,'live.gif');assert.equal(uploaded.type,'image/gif');
      assert.deepEqual(new Uint8Array(await uploaded.arrayBuffer()),new Uint8Array([1,2,3]));
      return Response.json({id:'100'});
    }
    assert.equal(url,imageUrl('44'));
    assert.equal(new Headers(init?.headers).has('Authorization'),false);
    assert.equal(init?.redirect,'manual');
    return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/gif','Content-Length':'3'}});
  })});
  try {
    const parts=await prepareQuoteMessages(store,client,post,'99');
    assert.equal(parts.length,1);assert.equal(parts[0]!.content,post.text);
    await client.sendMessage('11',parts[0]!);
    assert.equal(calls.length,3);assert.equal(client.requestsUsed,3);
  } finally {store.db.close();}
});

test('pure image quotes have no invented text and split more than ten attachments', async()=>{
  const images=Array.from({length:12},(_,index)=>({id:String(100+index),filename:`${index}.png`}));
  const {store,post}=await fixture('',images);
  const client=new DiscordClient('token',{fetcher:asFetch(async(url)=>url.includes('/api/')?Response.json(message(images.map(image=>({id:image.id,filename:image.filename,url:imageUrl(image.id),content_type:'image/png',size:3})))):new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}}))});
  try {
    const parts=await prepareQuoteMessages(store,client,post);
    assert.deepEqual(parts.map(part=>part.files?.length),[10,2]);
    assert.equal(parts.every(part=>part.content===undefined),true);
    assert.equal(parts.every(part=>part.postId===post.id),true);
  } finally {store.db.close();}
});

test('per-message 24 MiB budget separates large valid images',async()=>{
  const images=[{id:'44',filename:'one.png',size:13*1024*1024},{id:'45',filename:'two.png',size:13*1024*1024}];
  const {store,post}=await fixture('原句',images);
  const client=new DiscordClient('token',{fetcher:asFetch(async(url)=>url.includes('/api/')?Response.json(message(images.map(image=>({id:image.id,filename:image.filename,url:imageUrl(image.id),content_type:'image/png',size:image.size})))):new Response(new Uint8Array(images[0]!.size),{headers:{'Content-Type':'image/png'}}))});
  try {const parts=await prepareQuoteMessages(store,client,post);assert.deepEqual(parts.map(part=>part.files?.length),[1,1]);assert.equal(parts[0]!.content,'原句');assert.equal(parts[1]!.content,undefined);}
  finally {store.db.close();}
});

test('long quote text is not rewritten or truncated and emoji never splits between surrogates',async()=>{
  const text=' '.repeat(1999)+'😀'+'**原句** https://example.com/\n'.repeat(90);
  const {store,post}=await fixture(text);
  const client=new DiscordClient('token',{fetcher:asFetch(async()=>{throw Error('text quote does not need attachment fetch');})});
  try {
    const parts=await prepareQuoteMessages(store,client,post,'99');
    assert.equal(parts.map(part=>part.content).join(''),text);
    assert.equal(parts.every(part=>(part.content?.length ?? 0)<=2000),true);
    assert.equal(parts.slice(1).every(part=>part.message_reference===undefined),true);
    assert.equal(parts[0]!.message_reference?.message_id,'99');
    assert.equal(splitQuoteText(text).join(''),text);
  } finally {store.db.close();}
});

test('only saved image IDs survive edits; videos, new images and website previews are excluded',async()=>{
  const {store,post}=await fixture('',[{id:'44'},{id:'45',contentType:'video/mp4'}]);
  let reads=0;
  const client=new DiscordClient('token',{fetcher:asFetch(async()=>{reads++;return Response.json(message([{id:'999',filename:'new.png',url:imageUrl('999'),content_type:'image/png',size:3},{id:'45',filename:'movie.mp4',url:imageUrl('45'),content_type:'video/mp4',size:3}]));})});
  try {await assert.rejects(()=>prepareQuoteMessages(store,client,post),MediaUnavailableError);assert.equal(reads,1);}
  finally{store.db.close();}
});

test('deleted source or permanently missing images fall back to saved text; pure image quotes are unavailable',async()=>{
  for(const status of [403,404]) for(const text of ['原句','']) {
    const {store,post}=await fixture(text,[{id:'44'}]);
    const client=new DiscordClient('token',{fetcher:asFetch(async()=>new Response('',{status}))});
    try {
      if(text) assert.equal((await prepareQuoteMessages(store,client,post))[0]!.content,text);
      else await assert.rejects(()=>prepareQuoteMessages(store,client,post),MediaUnavailableError);
    }finally{store.db.close();}
  }
});

test('partial permanent image failure sends available images, while temporary image failure aborts for retry',async()=>{
  for(const status of [404,429,503]) {
    const {store,post}=await fixture('原句',[{id:'44'},{id:'45'}]);
    const client=new DiscordClient('token',{fetcher:asFetch(async(url)=>{
      if(url.includes('/api/')) return Response.json(message(['44','45'].map(id=>({id,filename:'image.png',url:imageUrl(id),content_type:'image/png'}))));
      return url.includes('/44/')?new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}}):new Response('',{status,headers:{'Retry-After':'7'}});
    })});
    try {
      if(status===404) assert.equal((await prepareQuoteMessages(store,client,post))[0]!.files?.length,1);
      else await assert.rejects(()=>prepareQuoteMessages(store,client,post),(error:unknown)=>error instanceof DiscordError && error.status===status && error.retryAfterMs===7000);
    }finally{store.db.close();}
  }
});

test('prepared images persist the exact downloaded content hashes in one bounded update despite missing images',async()=>{
  const images=[{id:'44'},{id:'45'},{id:'46'}];
  const {store,post}=await fixture('原句',images);
  const bytes=new Map([['45',new Uint8Array([1,2,3])],['46',new Uint8Array([4,5,6])]]);
  const calls:string[]=[];
  const client=new DiscordClient('token',{fetcher:asFetch(async url=>{
    calls.push(url);
    if(url.includes('/api/')) return Response.json(message(images.map(image=>({id:image.id,filename:'image.png',url:imageUrl(image.id),content_type:'image/png',size:3}))));
    const id=/\/attachments\/11\/(\d+)\//.exec(url)![1]!;
    return bytes.has(id)?new Response(bytes.get(id),{headers:{'Content-Type':'image/png'}}):new Response('',{status:404});
  })});
  try {
    const [plan]=await planQuoteMessages(store,client,post);
    store.queries=0;
    const part=await prepareQuotePart(store,client,post,plan!);
    assert.equal(store.queries,2,'one reference lookup and one fingerprint update, independent of attachment count');
    assert.equal(part.files?.length,2);assert.equal(calls.length,4);assert.equal(client.requestsUsed,4);
    const expected=await attachmentManifest({files:[file('image.png',bytes.get('45')!),file('image.png',bytes.get('46')!)]});
    assert.deepEqual(await store.all('SELECT attachment_id,content_sha256 FROM quote_media ORDER BY position'),[
      {attachment_id:'44',content_sha256:null},
      {attachment_id:'45',content_sha256:expected[0]!.sha256},
      {attachment_id:'46',content_sha256:expected[1]!.sha256},
    ]);
  }finally{store.db.close();}
});

test('fingerprint persistence never restores removed media or updates a concurrently withdrawn quote',async()=>{
  for(const change of ['withdraw','remove'] as const){
    const {store,post}=await fixture('原句',[{id:'44'}]);
    const client=new DiscordClient('token',{fetcher:asFetch(async url=>{
      if(url.includes('/api/'))return Response.json(message([{id:'44',filename:'image.png',url:imageUrl('44'),content_type:'image/png',size:3}]));
      if(change==='withdraw')await store.run("UPDATE posts SET status='excluded' WHERE id=?",[post.id]);
      else await store.run('DELETE FROM quote_media WHERE post_id=?',[post.id]);
      return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
    })});
    try{
      await prepareQuoteMessages(store,client,post);
      const saved=await store.all<{content_sha256:string|null}>('SELECT content_sha256 FROM quote_media WHERE post_id=?',[post.id]);
      assert.deepEqual(saved,change==='withdraw'?[{content_sha256:null}]:[]);
    }finally{store.db.close();}
  }
});

test('image fingerprint storage accepts only null or lowercase SHA-256 values',async()=>{
  const {store}=await fixture('原句',[{id:'44'}]);
  try{
    for(const value of ['','a'.repeat(63),'a'.repeat(65),'A'.repeat(64),'g'.repeat(64)])
      await assert.rejects(()=>store.run('UPDATE quote_media SET content_sha256=?',[value]),/CHECK constraint failed/);
    await store.run('UPDATE quote_media SET content_sha256=?',['0123456789abcdef'.repeat(4)]);
    await store.run('UPDATE quote_media SET content_sha256=NULL');
  }finally{store.db.close();}
});

test('CDN downloads reject unsafe URLs, redirects, non-images, dishonest lengths and per-file overflow',async()=>{
  const noNetwork=new DiscordClient('token',{fetcher:asFetch(async()=>{throw Error('unsafe URL fetched');})});
  for(const url of ['http://cdn.discordapp.com/attachments/11/44/a.png','https://cdn.discordapp.com.evil.test/attachments/11/44/a.png','https://discord.com/api/v10/users/@me','https://cdn.discordapp.com/avatars/1/a.png','https://u:p@cdn.discordapp.com/attachments/11/44/a.png']) await assert.rejects(()=>noNetwork.downloadAttachment(url),AttachmentUnavailableError);
  assert.equal(noNetwork.requestsUsed,0);
  const responses=[
    new Response(null,{status:302,headers:{Location:'https://evil.test'}}),
    new Response('html',{headers:{'Content-Type':'text/html'}}),
    new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png','Content-Length':'2'}}),
    new Response(new Uint8Array([1]),{headers:{'Content-Type':'image/png','Content-Length':String(MAX_ATTACHMENT_BYTES+1)}}),
    new Response(new Uint8Array(MAX_ATTACHMENT_BYTES+1),{headers:{'Content-Type':'image/png'}}),
  ];
  for(const response of responses) {
    const client=new DiscordClient('token',{fetcher:asFetch(async()=>response)});
    await assert.rejects(()=>client.downloadAttachment(imageUrl('44')),AttachmentUnavailableError);
  }
});

test('request allowance counts REST and CDN and does not make a request beyond the limit',async()=>{
  let calls=0;
  const client=new DiscordClient('token',{maxRequests:2,fetcher:asFetch(async(url)=>{calls++;return url.includes('/api/')?Response.json({id:'1'}):new Response(new Uint8Array([1]),{headers:{'Content-Type':'image/png'}});})});
  await client.getMe();await client.downloadAttachment(imageUrl('44'));
  await assert.rejects(()=>client.getMessage('11','22'),(error:unknown)=>error instanceof DiscordError && error.status===503);
  assert.equal(client.requestsUsed,2);assert.equal(calls,2);
});

test('attachment identity uses filename, size and SHA-256 rather than arbitrary empty content',async()=>{
  const payload={files:[file()]};
  const manifest=await attachmentManifest(payload);
  assert.equal(JSON.parse(JSON.stringify(manifest))[0].size,3);assert.match(manifest[0]!.sha256,/^[a-f0-9]{64}$/);
  let downloads=0;
  const client=new DiscordClient('token',{fetcher:asFetch(async(url)=>{downloads++;return new Response(url.includes('/45/')?new Uint8Array([9,8,7]):new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});})});
  assert.equal(await matchesAttachmentManifest(client,message([{id:'44',filename:'image.png',url:imageUrl('44'),size:3}]),manifest),true);
  assert.equal(await matchesAttachmentManifest(client,message([{id:'45',filename:'image.png',url:imageUrl('45'),size:3}]),manifest),false);
  assert.equal(await matchesAttachmentManifest(client,message([{id:'44',filename:'other.png',url:imageUrl('44'),size:3}]),manifest),false);
  assert.equal(await matchesAttachmentManifest(client,message([{id:'44',filename:'image.png',url:imageUrl('44'),size:4}]),manifest),false);
  assert.equal(await matchesAttachmentManifest(client,message([{id:'44',filename:'image.png',url:imageUrl('44'),size:3}]),[]),false);
  assert.equal(await matchesAttachmentManifest(client,message([]),manifest),false);
  assert.equal(downloads,2);
});

test('image-only reconciliation retains temporary CDN failures for queue retry',async()=>{
  const manifest=await attachmentManifest({files:[file()]});
  const client=new DiscordClient('token',{fetcher:asFetch(async()=>new Response('',{status:503}))});
  await assert.rejects(()=>matchesAttachmentManifest(client,message([{id:'44',filename:'image.png',url:imageUrl('44'),size:3}]),manifest),DiscordError);
});

test('durable part planning downloads no bytes, and queued preparation downloads only that part',async()=>{
  const {planQuoteMessages,prepareQuotePart}=await import('../src/discord/media.ts');
  const images=[{id:'44',filename:'one.png',size:13*1024*1024},{id:'45',filename:'two.png',size:13*1024*1024}];
  const {store,post}=await fixture('原句',images);
  const calls:string[]=[];
  const client=new DiscordClient('token',{fetcher:asFetch(async url=>{
    calls.push(url);
    return url.includes('/api/')?Response.json(message(images.map(image=>({id:image.id,filename:image.filename,url:imageUrl(image.id),content_type:'image/png',size:image.size})))):new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/png'}});
  })});
  try {
    const plans=await planQuoteMessages(store,client,post,'99');assert.equal(calls.length,0);assert.equal(plans.length,2);
    const serialized=JSON.stringify(plans);assert.doesNotMatch(serialized,/ex=|hm=|https:|\\"data\\"/);
    const restored=JSON.parse(serialized) as typeof plans;
    const part=await prepareQuotePart(store,client,post,restored[1]!);
    assert.equal(part.content,undefined);assert.deepEqual(part.sourceAttachmentIds,['45']);
    assert.deepEqual(calls,['https://discord.com/api/v10/channels/11/messages/22',imageUrl('45')]);
    assert.equal(part.message_reference,undefined);
  }finally{store.db.close();}
});

test('image download timeout is retryable and never exposes signed URLs or credentials',async()=>{
  const client=new DiscordClient('private-token',{timeoutMs:5,fetcher:asFetch(async(_url,init)=>new Promise((_resolve,reject)=>{
    init!.signal!.addEventListener('abort',()=>reject(new Error('private-token hm=secret')), {once:true});
  }))});
  await assert.rejects(()=>client.downloadAttachment(imageUrl('44')),(error:unknown)=>error instanceof DiscordError && error.status===504 && !/private-token|hm=|https:/.test(error.message));
});

test('discarding a failed original interaction response is an anonymous idempotent webhook delete',async()=>{
  let calls=0;
  const client=new DiscordClient('private-token',{fetcher:asFetch(async(url,init)=>{
    calls++;assert.equal(url,'https://discord.com/api/v10/webhooks/app/interaction/messages/@original');
    assert.equal(init?.method,'DELETE');assert.equal(new Headers(init?.headers).has('Authorization'),false);
    return new Response(null,{status:204});
  })});
  await client.deleteOriginalInteraction('app','interaction');assert.equal(calls,1);
});
