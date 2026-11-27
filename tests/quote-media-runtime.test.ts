import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

async function runtime(source: string, intercept: (request: Request) => Promise<Response>) {
  const bundle=await build({stdin:{contents:source,resolveDir:fileURLToPath(new URL('../',import.meta.url)),sourcefile:'quote-media-runtime.ts',loader:'ts'},write:false,bundle:true,format:'esm',platform:'browser',target:'es2023'});
  return new Miniflare({...convertV4MiniflareOptions({modules:true,compatibilityDate:'2026-09-21',script:bundle.outputFiles[0]!.text,outboundService:intercept as never}),cf:false,telemetry:{enabled:false}});
}

test('workerd uses native fetch for anonymous images and real multipart with no internal fields',async()=>{
  const calls:string[]=[];
  const worker=await runtime(`
    import {DiscordClient} from './src/discord/client.ts';
    export default {async fetch(){try{
      const client=new DiscordClient('synthetic-token');
      const image=await client.downloadAttachment('https://cdn.discordapp.com/attachments/11/22/picture.gif?ex=fresh');
      await client.sendMessage('11',{postId:'discord:22',sourceAttachmentIds:['22'],quoteParts:[],content:'原句 @everyone',files:[{filename:'picture.gif',data:image.data,contentType:image.contentType}],nonce:'quote-test'});
      return Response.json({ok:true,requests:client.requestsUsed});
    }catch(error){return Response.json({error:error.message},{status:500});}}};
  `,async request=>{
    const url=new URL(request.url);calls.push(`${request.method} ${url.hostname}`);
    if(url.hostname==='cdn.discordapp.com') {
      assert.equal(request.headers.has('Authorization'),false);
      return new Response(new Uint8Array([71,73,70,56,57,97]),{headers:{'Content-Type':'image/gif','Content-Length':'6'}});
    }
    assert.equal(url.hostname,'discord.com');assert.equal(request.headers.get('Authorization'),'Bot synthetic-token');
    assert.match(request.headers.get('Content-Type') ?? '',/^multipart\/form-data; boundary=/);
    const form=await request.formData();
    const payload=JSON.parse(String(form.get('payload_json')));
    assert.equal(payload.content,'原句 @everyone');assert.deepEqual(payload.allowed_mentions,{parse:[],replied_user:false});
    assert.deepEqual(payload.attachments,[{id:0,filename:'picture.gif'}]);assert.equal(payload.enforce_nonce,true);
    for(const internal of ['files','postId','sourceAttachmentIds','quoteParts','imageUrl']) assert.equal(payload[internal],undefined);
    const file=form.get('files[0]') as File;
    assert.equal(file.name,'picture.gif');assert.equal(file.type,'image/gif');assert.equal(file.size,6);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()),new Uint8Array([71,73,70,56,57,97]));
    return Response.json({id:'99'});
  });
  try {
    const response=await worker.dispatchFetch('https://local.test/');
    const result=await response.json();assert.equal(response.status,200,JSON.stringify(result));
    assert.deepEqual(result,{ok:true,requests:2});
    assert.deepEqual(calls,['GET cdn.discordapp.com','POST discord.com']);
  }finally{await worker.dispose();}
});

test('workerd webhook interaction edits upload images without leaking bot credentials to webhook route',async()=>{
  const worker=await runtime(`
    import {DiscordClient} from './src/discord/client.ts';
    export default {async fetch(){try{
      const client=new DiscordClient('synthetic-token');
      await client.editOriginalInteraction('11','synthetic-interaction',{flags:64|4,files:[{filename:'one.png',data:new Uint8Array([0,1,2,3]).subarray(1,3),contentType:'image/png'}]});
      return new Response('ok');
    }catch(error){return Response.json({error:error.message},{status:500});}}};
  `,async request=>{
    assert.equal(request.method,'PATCH');assert.equal(request.headers.has('Authorization'),false);
    const form=await request.formData();const payload=JSON.parse(String(form.get('payload_json')));
    assert.equal(payload.flags,4);assert.deepEqual(payload.allowed_mentions,{parse:[],replied_user:false});
    const file=form.get('files[0]') as File;assert.deepEqual(new Uint8Array(await file.arrayBuffer()),new Uint8Array([1,2]));
    return Response.json({id:'99'});
  });
  try {const response=await worker.dispatchFetch('https://local.test/');assert.equal(response.status,200,await response.text());}
  finally{await worker.dispose();}
});
