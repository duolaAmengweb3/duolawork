import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {DuolaWorkApp} from '../src/server/app.js';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/iNQAAAAASUVORK5CYII=','base64');
async function fixture(t:test.TestContext){
 const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-quote-http-')));
 const app=new DuolaWorkApp({dbPath:path.join(temp,'db'),filesDir:path.join(temp,'files'),autoImportAgentHub:false});
 app.db.setSetting('duolabase',{enabled:false});
 app.db.upsertMember({id:'m',name:'Fixture',platformId:'mock',driverKind:'mock',location:'local',status:'ready',statusMessage:'',config:{},capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:4}});
 const source=app.threads.createThread({title:'源',activeOwnerMemberId:'m'}), target=app.threads.createThread({title:'目标',activeOwnerMemberId:'m'});
 const image=app.space.saveChatImageBuffer({threadId:source.id,name:'源图.png',buffer:png,uploaderId:'owner'});
 app.registry.mockDriver.handlers.set('m',async()=>({text:'完成'}));
 const original=await app.threads.sendUserMessage({threadId:source.id,body:`原文\n![源图](${image.url})`});
 const {url}=await app.listen(0,'127.0.0.1');
 t.after(async()=>{await app.close();fs.rmSync(temp,{recursive:true,force:true});});
 const post=(threadId:string,route:string,body:object)=>fetch(url+'/api/v2/threads/'+threadId+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 const refs=[{threadId:source.id,messageId:original.userMessage.id}];
 return {app,source,target,image,original,post,refs};
}

test('Quoted chat and space images arrive as target-owned byte-identical attachments; retries do not duplicate or mutate the source',async t=>{
 const {app,source,target,image,post,refs}=await fixture(t);const seen:Array<any>=[];
 const file=app.space.saveFileBuffer({threadId:source.id,name:'资料图.png',mimeType:'image/png',buffer:Buffer.concat([png,Buffer.from([0])])});
 const second=await app.threads.sendUserMessage({threadId:source.id,body:`![资料图](/api/v2/space/files/${file.id})`});
 app.registry.mockDriver.handlers.set('m',async input=>{seen.push(input);return {text:'已收到完整引用'};});
 const body={body:`> ![源图](${image.url})\n> ![资料图](/api/v2/space/files/${file.id})\n\n请检查图片`,messageReferences:[...refs,{threadId:source.id,messageId:second.userMessage.id}],idempotencyKey:'quote-once'};
 assert.equal((await post(target.id,'/messages',body)).status,200);
 assert.equal(seen.length,1);assert.equal(seen[0].images.length,2);
 const expected=[png,Buffer.concat([png,Buffer.from([0])])].map(b=>createHash('sha256').update(b).digest('hex'));
 assert.deepEqual(seen[0].images.map((i:any)=>createHash('sha256').update(Buffer.from(i.dataBase64,'base64')).digest('hex')),expected);
 const count=()=>Number(app.db.sqlite.prepare('SELECT COUNT(*) AS n FROM v2_chat_images WHERE thread_id=?').get(target.id)!.n);
 assert.equal(count(),2);
 assert.equal((await post(target.id,'/messages',body)).status,200);assert.equal(count(),2);assert.equal(seen.length,1);
 assert.equal(app.space.getChatImageWithPath(image.id)?.image.threadId,source.id);
 const stored=app.threads.listMessages(target.id).find(m=>m.authorKind==='user')!;assert.ok(!stored.body.includes(image.url));
 for(const match of stored.body.matchAll(/\/api\/v2\/chat-images\/([\w-]+)/g)) assert.equal(app.space.getChatImageWithPath(match[1])!.image.threadId,target.id);
});

test('Both explicit queue and busy-message fallback preserve transferred images until the existing turn completes',async t=>{
 const {app,target,image,post,refs}=await fixture(t);let finish!:()=>void;let entered!:()=>void;
 const gate=new Promise<void>(r=>finish=r),started=new Promise<void>(r=>entered=r);const seen:any[]=[];
 app.registry.mockDriver.handlers.set('m',async input=>{seen.push(input);if(seen.length===1){entered();await gate;}return {text:'继续完成'};});
 const running=app.threads.sendUserMessage({threadId:target.id,body:'已有执行'});await started;
 try{
  const payload={body:`> ![源图](${image.url})\n\n补充要求`,messageReferences:refs,autoDeliver:true};
  assert.equal((await post(target.id,'/queue',{...payload,clientRequestId:'queue-image'})).status,202);
  assert.equal((await post(target.id,'/messages',{...payload,idempotencyKey:'busy-image'})).status,202);
  assert.equal(seen.length,1,'Quoted images cannot kill or prematurely restart the current turn');
  const queued=app.threads.queue.snapshot(target.id);assert.equal(queued.items.length,2);assert.ok(queued.items.every(i=>!i.body.includes(image.url)));
 }finally{finish();await running;}
 for(let i=0;i<200&&seen.length<3;i++)await delay(10);
 assert.equal(seen.length,3);assert.ok(seen.slice(1).every(input=>input.images?.length===1));
});

test('Bad source bindings never grant image access; unavailable quoted images warn without blocking ordinary chat',async t=>{
 const {app,source,target,image,post,original}=await fixture(t);const seen:any[]=[];
 app.registry.mockDriver.handlers.set('m',async input=>{seen.push(input);return {text:'普通对话仍可继续'};});
 const quoted=`> ![图](${image.url})\n\n继续`;
 assert.equal((await post(target.id,'/messages',{body:quoted,messageReferences:[{threadId:target.id,messageId:original.userMessage.id}]})).status,200);
 assert.equal(seen[0].images?.length??0,0);assert.match(seen[0].prompt,/部分图片暂时无法读取/);
 assert.equal(app.db.sqlite.prepare('SELECT COUNT(*) AS n FROM v2_chat_images WHERE thread_id=?').get(target.id)!.n,0);
 assert.equal((await post(target.id,'/messages',{body:'无需引用的普通消息'})).status,200);
 assert.equal(app.threads.listMessages(target.id).at(-1)?.turnStatus,'completed');
});
