import assert from 'node:assert/strict';
import test from 'node:test';
import { isBotMention, queueMention } from '../src/mentions.ts';
import { pollChat } from '../src/chat.ts';
import { dispatch } from '../src/outbox.ts';
import { Store } from '../src/store.ts';
import { DiscordClient, DiscordError, type DiscordMessage, type MessagePayload } from '../src/discord/client.ts';
import { createTestStore } from './helpers/d1.ts';
import type { Env } from '../src/types.ts';
const NOW=Date.parse('2026-09-22T05:00:00Z');
const BOT='1234';
const QUOTE='discord:201';
function message(id='101',overrides:Partial<DiscordMessage>={}):DiscordMessage {
 return {id,channel_id:'channel',author:{id:'member'},content:`<@${BOT}> 怕鬼`,mentions:[{id:BOT,bot:true}],timestamp:new Date(NOW).toISOString(),edited_timestamp:null,type:0,...overrides};
}
async function quote(s:Store,id='201',text='我自己可以。大概。',status='posted',mediaMissing=0) {
 const postId=`discord:${id}`;
 await s.run("INSERT INTO posts(id,author,text,url,published_at,kind,first_seen,status,delivered_at,week) VALUES (?,'member',?,?,?,'quote',?,?,?,'2026-09-21')",[postId,text,`https://discord.com/channels/guild/channel/${id}`,new Date(NOW).toISOString(),NOW,status,NOW]);
 await s.run("INSERT INTO quote_sources(post_id,guild_id,channel_id,message_id,author_id,author_name,original_at,collected_at,historical,baseline_complete,media_missing) VALUES (?,'guild','channel',?,'member','原作者',?,?,0,1,?)",[postId,id,NOW,NOW,mediaMissing]);
 await s.run("INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES (?,?,'channel','source',?)",[id,postId,NOW]);
 return postId;
}
async function seed(s:Store) {
 await quote(s);
 await quote(s,'204','撤下的金句','excluded');
 await quote(s,'205','暫時無法顯示','posted',1);
 await s.run("INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES ('legacy','example_author','舊貼文','https://example.org/@example_author/post/legacy','post',?,'posted')",[NOW]);
 await s.run("INSERT INTO featured(post_id,week,votes,selected_at,active,bubble_enabled) VALUES (?,'2026-09-21',5,?,1,0),('legacy','2026-09-21',99,?,1,1)",[QUOTE,NOW,NOW]);
}
const env=(db:D1Database):Env=>({DB:db,DISCORD_BOT_TOKEN:'test',DISCORD_APPLICATION_ID:BOT,DISCORD_GUILD_ID:'guild',DISCORD_PUBLIC_KEY:'',TASKS:{async run(){}}});
class MentionsDiscord extends DiscordClient {
 messages:DiscordMessage[]=[];sent:MessagePayload[]=[];ambiguous=false;
 constructor(){super('test');}
 override async getMessages(_channel:string,options:{before?:string;after?:string;limit?:number}={}){return this.messages.filter(m=>!options.after||BigInt(m.id)>BigInt(options.after)).slice().reverse().slice(0,options.limit??100);}
 override async getMessage(_channel:string,id:string){const m=this.messages.find(m=>m.id===id);if(!m)throw new DiscordError('missing',404,0,10008);return m;}
 override async sendMessage(channel:string,payload:MessagePayload){this.sent.push(payload);const sent=message(String(1000+this.sent.length),{author:{id:BOT,bot:true},mentions:[],content:payload.content??'',channel_id:channel,nonce:payload.nonce,message_reference:payload.message_reference,attachments:payload.files?.map((file,index)=>({id:String(index),filename:file.filename,size:file.data.length,url:`https://cdn.discordapp.com/attachments/channel/copy/${file.filename}`}))});this.messages.push(sent);if(this.ambiguous){this.ambiguous=false;throw new DiscordError('network',503);}return sent;}
 override async downloadAttachment(_url:string){return {data:new Uint8Array([1,2,3]),contentType:'image/png'};}
}

test('resolved direct tags and reply pings count; everyone, role tags, code and automated messages do not',()=>{
 assert.ok(isBotMention(message(),BOT));assert.ok(isBotMention(message('102',{type:19,content:'真的假的'}),BOT));
 for(const overrides of [{mentions:[],content:'@everyone <@&1234>'},{mentions:[],content:'`<@1234>`'},{mentions:[{id:'999'}]},{author:{id:'otherbot',bot:true}},{webhook_id:'webhook'},{edited_timestamp:new Date(NOW).toISOString()},{content:'/sig 說明 <@1234>'},{type:20}])assert.equal(isBotMention(message('103',overrides),BOT),false);
 assert.equal(isBotMention(message(),undefined),false);
});

test('tags choose a collected server quote when the hall is still empty',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await quote(s);
 assert.equal(await s.one('SELECT * FROM featured'),null);
 assert.ok(await queueMention(s,message(),BOT,NOW));
 const job=await s.one<{payload:string}>("SELECT payload FROM outbox WHERE id='mention:101'");
 assert.equal(JSON.parse(job!.payload).postId,'discord:201');
});

test('tags exclude withdrawn, unavailable and legacy posts, allow bubble-disabled quotes, and persist the choice across retries',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await seed(s);
 assert.ok(await queueMention(s,message(),BOT,NOW));
 const before=await s.one<{payload:string}>("SELECT payload FROM outbox WHERE id='mention:101'");
 assert.equal(JSON.parse(before!.payload).postId,QUOTE);
 assert.equal(await queueMention(s,message(),BOT,NOW+1000),false);
 assert.deepEqual(await s.one("SELECT payload FROM outbox WHERE id='mention:101'"),before);
 assert.equal(await s.one('SELECT * FROM draw_history'),null);
 assert.equal(await s.one('SELECT * FROM xp_events'),null);
});

test('tags include hall, retired and ordinary quotes without prioritizing the hall or consuming draw cycles',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await seed(s);
 await quote(s,'202','已退殿堂');await quote(s,'203','還沒進殿堂');
 await s.run("INSERT INTO featured(post_id,week,votes,selected_at,active,retired) VALUES ('discord:202','2026-09-21',50,?,0,1)",[NOW]);
 await s.run("INSERT INTO draw_history(post_id,cycle,drawn_at) VALUES (?,3,?)",[QUOTE,NOW-1000]);
 const history=await s.all('SELECT * FROM draw_history');
 // Make SQLite's random ordering reproducible rather than relying on a lucky sample.
 let randomState=0x5eed;
 s.db.sqlite.function('random',()=>{randomState=(Math.imul(randomState,1664525)+1013904223)>>>0;return randomState;});
 for(let index=0;index<24;index++)await queueMention(s,message(String(300+index)),BOT,NOW);
 const jobs=await s.all<{postId:string}>("SELECT DISTINCT json_extract(payload,'$.postId') AS postId FROM outbox ORDER BY postId");
 assert.deepEqual(jobs,[{postId:QUOTE},{postId:'discord:202'},{postId:'discord:203'}]);
 assert.deepEqual(await s.all('SELECT * FROM draw_history'),history);
 assert.equal(await s.one('SELECT * FROM draw_responses'),null);
});

test('chat tags override keyword bubbling without duplicate XP or duplicate replies',async t=>{
 const setup=createTestStore();t.after(()=>setup.db.close());await seed(setup);
 await setup.run("INSERT INTO chat_channels(channel_id,cursor) VALUES ('channel','100')");
 await setup.run("UPDATE featured SET bubble_enabled=1 WHERE post_id=?",[QUOTE]);
 await setup.run("INSERT INTO keywords(post_id,word,origin) VALUES (?,'怕鬼','auto')",[QUOTE]);
 const d=new MentionsDiscord();d.messages=[message(),message('102')];
 for(let attempt=0;attempt<2;attempt++){
  const s=new Store(setup.db,44);await pollChat(s,d,{bot_id:BOT},NOW+attempt,'channel');assert.ok(s.queries<=44);
  await setup.run("UPDATE chat_channels SET cursor='100'");
 }
 assert.equal((await setup.one<{n:number}>("SELECT COUNT(*) AS n FROM outbox WHERE kind='mention'"))!.n,2);
 assert.equal(await setup.one("SELECT * FROM outbox WHERE kind='bubble'"),null);
 assert.equal((await setup.one<{n:number}>('SELECT COUNT(*) AS n FROM xp_events'))!.n,2);
});

test('historical tags queue without changing chat progress or XP, and already queued replies are not duplicated',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await seed(s);await s.run("INSERT INTO chat_channels(channel_id,cursor) VALUES ('channel','999')");
 assert.ok(await queueMention(s,message('101',{timestamp:new Date(NOW-86400000).toISOString()}),BOT,NOW));
 await s.enqueue('bubble:102','bubble','channel',{postId:QUOTE,replyTo:'102'},NOW);
 assert.equal(await queueMention(s,message('102'),BOT,NOW),false);
 assert.equal((await s.one<{cursor:string}>('SELECT cursor FROM chat_channels'))!.cursor,'999');
 assert.equal(await s.one('SELECT * FROM xp_events'),null);
});

test('reply delivery stays plain, references the tag and registers a vote-countable copy exactly once',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await seed(s);await queueMention(s,message(),BOT,NOW);
 const d=new MentionsDiscord();await dispatch(s,d,env(s.db),{bot_id:BOT},NOW);await dispatch(s,d,env(s.db),{bot_id:BOT},NOW+1000);
 assert.equal(d.sent.length,1);assert.equal(d.sent[0]!.content,'我自己可以。大概。');assert.equal(d.sent[0]!.embeds,undefined);
 assert.equal(d.sent[0]!.message_reference?.message_id,'101');assert.deepEqual(d.sent[0]!.allowed_mentions,{parse:[],replied_user:false});
 assert.deepEqual(await s.all("SELECT post_id,kind FROM post_messages WHERE kind='mention'"),[{post_id:QUOTE,kind:'mention'}]);
});

test('ambiguous sends reconcile the existing reply without a second send',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await seed(s);await queueMention(s,message(),BOT,NOW);
 const d=new MentionsDiscord();d.ambiguous=true;await dispatch(s,d,env(s.db),{bot_id:BOT},NOW);
 assert.equal((await s.one<{status:string}>("SELECT status FROM outbox WHERE id='mention:101'"))!.status,'uncertain');
 await dispatch(s,d,env(s.db),{bot_id:BOT},NOW+120000);assert.equal(d.sent.length,1);
 assert.equal((await s.one<{status:string}>("SELECT status FROM outbox WHERE id='mention:101'"))!.status,'sent');
});

test('withdrawal before delivery cancels a mention response; genuinely empty quote pools reply briefly',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await seed(s);await queueMention(s,message(),BOT,NOW);
 await s.run("UPDATE posts SET status='excluded' WHERE id=?",[QUOTE]);const d=new MentionsDiscord();await dispatch(s,d,env(s.db),{bot_id:BOT},NOW);assert.equal(d.sent.length,0);
 await queueMention(s,message('102'),BOT,NOW);await dispatch(s,d,env(s.db),{bot_id:BOT},NOW+1000);
 assert.equal(d.sent.length,1);assert.equal(d.sent[0]!.content,'我現在沒東西能回。');assert.equal(d.sent[0]!.message_reference?.message_id,'102');
 assert.equal(await s.one("SELECT * FROM post_messages WHERE kind='mention'"),null);
});

test('retiring a quote before delivery does not cancel the tag reply',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await seed(s);await queueMention(s,message(),BOT,NOW);
 await s.run('UPDATE featured SET active=0,retired=1 WHERE post_id=?',[QUOTE]);
 const d=new MentionsDiscord();await dispatch(s,d,env(s.db),{bot_id:BOT},NOW);
 assert.equal(d.sent.length,1);assert.equal(d.sent[0]!.content,'我自己可以。大概。');
 assert.deepEqual(await s.one("SELECT post_id,kind FROM post_messages WHERE kind='mention'"),{post_id:QUOTE,kind:'mention'});
});

test('a pure-image quote outside the hall replies with its image and keeps a vote-countable mapping',async t=>{
 const s=createTestStore();t.after(()=>s.db.close());await quote(s,'201','');
 await s.run("INSERT INTO quote_media(post_id,attachment_id,filename,content_type,size,position) VALUES (?,'image','quote.png','image/png',3,0)",[QUOTE]);
 await queueMention(s,message(),BOT,NOW);
 const d=new MentionsDiscord();d.messages=[message('201',{content:'',mentions:[],attachments:[{id:'image',filename:'quote.png',content_type:'image/png',size:3,url:'https://cdn.discordapp.com/attachments/channel/201/quote.png'}]})];
 await dispatch(s,d,env(s.db),{bot_id:BOT},NOW);
 assert.equal(d.sent.length,1);assert.equal(d.sent[0]!.content,undefined);
 assert.deepEqual(d.sent[0]!.files?.map(file=>({filename:file.filename,bytes:Array.from(file.data)})),[{filename:'quote.png',bytes:[1,2,3]}]);
 assert.deepEqual(d.sent[0]!.allowed_mentions,{parse:[],replied_user:false});
 assert.equal(d.sent[0]!.message_reference?.message_id,'101');
 assert.deepEqual(await s.one("SELECT post_id,kind FROM post_messages WHERE kind='mention'"),{post_id:QUOTE,kind:'mention'});
 assert.equal(await s.one('SELECT * FROM draw_history'),null);
});
