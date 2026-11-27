import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {
 claimSharedImages,recentImageKeysSql,releaseSharedImagesStatements,sharedImageDoneStatements,
} from '../src/shared-images.ts';
import type {QuoteAttachmentManifest} from '../src/discord/media.ts';
import {createTestStore} from './helpers/d1.ts';

const NOW=Date.parse('2026-11-11T15:00:00Z');
const hash=(n:number)=>n.toString(16).padStart(64,'0');
const manifest=(...ids:number[]):QuoteAttachmentManifest[]=>ids.map(n=>({filename:`${n}.png`,size:3,sha256:hash(n)}));
function fixture(t:TestContext){const store=createTestStore();t.after(()=>store.db.close());return store;}
async function deliver(store:ReturnType<typeof createTestStore>,id:string,images:number[],at:number,messageId=id){
 await store.batch(sharedImageDoneStatements(id,messageId,manifest(...images),at));
}

test('shared image claims reject a recent image without partially reserving the rest',async t=>{
 const store=fixture(t);await deliver(store,'ambient',[1],NOW);
 assert.equal(await claimSharedImages(store,'image-draw',manifest(2,1),NOW+1),false);
 assert.deepEqual(await store.all('SELECT * FROM shared_image_claims'),[]);
 assert.equal(await claimSharedImages(store,'mention',manifest(2,3),NOW+1),true);
 assert.equal((await store.all('SELECT * FROM shared_image_claims')).length,2);
});

test('seven individual images share one window while text cannot expire them',async t=>{
 const store=fixture(t);await deliver(store,'image-draw',[1],NOW,'100');
 await deliver(store,'ambient',[2,3,4],NOW+1,'101');
 await deliver(store,'mention',[5,6,7],NOW+2,'102');
 for(let i=0;i<10;i++)await deliver(store,`text-${i}`,[],NOW+3+i,`20${i}`);
 assert.equal(await claimSharedImages(store,'daily',manifest(1),NOW+20),false);
 await deliver(store,'daily',[8],NOW+21,'103');
 assert.equal(await claimSharedImages(store,'image-draw-again',manifest(1),NOW+22),true);
 assert.deepEqual((await store.all<{image_key:string}>(recentImageKeysSql)).map(r=>r.image_key),[8,7,6,5,4,3,2].map(n=>`sha256:${hash(n)}`));
});

test('concurrent features reserve images atomically and retry only their own reservations',async t=>{
 const store=fixture(t);
 const choices=await Promise.all([
  claimSharedImages(store,'draw',manifest(1,2),NOW),
  claimSharedImages(store,'tag',manifest(2,3),NOW),
 ]);
 assert.deepEqual(choices,[true,false]);
 assert.equal(await claimSharedImages(store,'draw',manifest(1,2),NOW+1),true);
 assert.equal(await claimSharedImages(store,'archaeology',manifest(1),NOW+1000000),false,'claims do not expire while a send may be uncertain');
 await store.batch(releaseSharedImagesStatements('tag'));
 assert.equal(await claimSharedImages(store,'archaeology',manifest(1),NOW+1000001),false,'another job cannot release the draw reservation');
 await store.batch(releaseSharedImagesStatements('draw'));
 assert.equal(await claimSharedImages(store,'archaeology',manifest(1),NOW+1000002),true);
});

test('success and reconciliation record images once at the actual send time and release only their job',async t=>{
 const store=fixture(t);assert.equal(await claimSharedImages(store,'uncertain',manifest(1,2),NOW),true);
 assert.equal(await claimSharedImages(store,'other',manifest(3),NOW),true);
 await deliver(store,'later',[4],NOW+100,'200');
 const statements=sharedImageDoneStatements('uncertain','100',manifest(1,2),NOW+1);
 await store.batch(statements);await store.batch(statements);
 assert.deepEqual(await store.all('SELECT message_id,position,job_id,sent_at FROM shared_image_deliveries ORDER BY message_id,position'),[
  {message_id:'100',position:0,job_id:'uncertain',sent_at:NOW+1},
  {message_id:'100',position:1,job_id:'uncertain',sent_at:NOW+1},
  {message_id:'200',position:0,job_id:'later',sent_at:NOW+100},
 ]);
 assert.deepEqual(await store.all('SELECT job_id FROM shared_image_claims'),[{job_id:'other'}]);
 assert.equal((await store.one<{image_key:string}>(recentImageKeysSql))!.image_key,`sha256:${hash(4)}`);
});

test('text-only work needs no claim query and invalid or duplicated images are never admitted',async t=>{
 const store=fixture(t),before=store.queries;
 assert.equal(await claimSharedImages(store,'text',[],NOW),true);assert.equal(store.queries,before);
 assert.equal(await claimSharedImages(store,'bad',manifest(1,1),NOW),false);
 assert.equal(await claimSharedImages(store,'bad',[{filename:'bad',size:3,sha256:'wrong'}],NOW),false);
 assert.equal(store.queries,before);
});

test('all direct cancellation paths release their claims while ambiguous and pending jobs retain them',async t=>{
 const store=fixture(t);
 for(const [index,status]of ['cancelled','suppressed','deleted','pending','sending','uncertain'].entries()){
  const id=`job-${status}`;
  await store.enqueue(id,'ambient','channel',{},NOW);
  assert.equal(await claimSharedImages(store,id,manifest(index+1),NOW),true);
  if(status==='deleted')await store.run('DELETE FROM outbox WHERE id=?',[id]);
  else await store.run('UPDATE outbox SET status=? WHERE id=?',[status,id]);
  const kept=await store.one('SELECT job_id FROM shared_image_claims WHERE job_id=?',[id]);
  assert.equal(kept!==null,['pending','sending','uncertain'].includes(status),status);
 }
});

test('late reconciliation preserves duplicate positions in an already public legacy batch',async t=>{
 const store=fixture(t);
 await store.batch(sharedImageDoneStatements('old-send','100',manifest(1,1),NOW));
 assert.deepEqual((await store.all<{image_key:string}>(recentImageKeysSql)).map(r=>r.image_key),[`sha256:${hash(1)}`,`sha256:${hash(1)}`]);
 assert.equal(await claimSharedImages(store,'new-send',manifest(1),NOW+1),false);
});

test('migration imports only actual successful scoped images and preserves ambiguous reservations',t=>{
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 const root=fileURLToPath(new URL('../migrations/',import.meta.url));
 const files=readdirSync(root).filter(f=>f.endsWith('.sql')).sort();
 for(const file of files.filter(f=>f<'0018_shared_images.sql'))sqlite.exec(readFileSync(`${root}/${file}`,'utf8'));
 const insert=sqlite.prepare(`INSERT INTO outbox(id,kind,channel_id,payload,status,created_at,attempted_at,message_id,next_at) VALUES (?,?,?,?,?,?,?,?,${NOW})`);
 const sent=(id:string,kind:string,images:number[],parentJobId?:string,status='sent')=>insert.run(id,kind,'channel',JSON.stringify({attachmentManifest:manifest(...images),...(parentJobId?{parentJobId}:{})}),status,NOW,NOW+1,status==='sent'?id:null);
 for(const kind of ['image_draw','ambient','mention','daily'])sent(kind,kind,[1]);
 sent('more','quote_part',[2,3],'ambient');sent('text','mention',[]);
 sent('outside','weekly',[4]);sent('outside-more','quote_part',[5],'outside');
 sent('pending','ambient',[6],undefined,'pending');sent('cancelled','mention',[7],undefined,'cancelled');
 sent('ambiguous','daily',[8],undefined,'uncertain');sent('sending','quote_part',[9],'ambient','sending');
 sqlite.prepare(`INSERT INTO posts(id,author,text,url,kind,first_seen,status) VALUES ('discord:22','author','','url','quote',?,'posted')`).run(NOW);
 sqlite.prepare("INSERT INTO post_messages(message_id,post_id,channel_id,kind,sent_at) VALUES ('daily','discord:22','channel','daily',?)").run(NOW+100);
 insert.run('bad-json','mention','channel','{invalid','sent',NOW,NOW,'bad');
 insert.run('bad-items','mention','channel',JSON.stringify({attachmentManifest:['bad',null,1,{sha256:'WRONG'}]}),'sent',NOW,NOW,'bad-items');
 sqlite.exec(readFileSync(`${root}/0018_shared_images.sql`,'utf8'));
 const deliveries=sqlite.prepare('SELECT job_id,position FROM shared_image_deliveries ORDER BY job_id,position').all().map(r=>({...r}));
 assert.deepEqual(deliveries,[{job_id:'ambient',position:0},{job_id:'daily',position:0},{job_id:'image_draw',position:0},{job_id:'mention',position:0},{job_id:'more',position:0},{job_id:'more',position:1}]);
 assert.equal(sqlite.prepare("SELECT sent_at FROM shared_image_deliveries WHERE job_id='daily'").get()!.sent_at,NOW+100);
 assert.deepEqual(sqlite.prepare('SELECT job_id FROM shared_image_claims ORDER BY job_id').all().map(r=>({...r})),[{job_id:'ambiguous'},{job_id:'sending'}]);
});
