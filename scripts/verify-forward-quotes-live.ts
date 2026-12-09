/** Explicit receiving-driver proof; source data is an isolated fixture, never a user's conversation. */
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import {createHash} from 'node:crypto';
import {chromium} from 'playwright';
import {DuolaWorkApp} from '../src/server/app.js';
if(!process.argv.includes('--live'))throw Error('Use --live to run the real configured local driver');
const out=path.resolve('evidence/forward-fix-443');fs.mkdirSync(out,{recursive:true});
const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-live-quote-')));
const protectedNames=['config.json','vault.enc','vault-key.oscrypt','browser-profiles.json','agent-connections.json','native-coding.json'];
const hashes=()=>Object.fromEntries(protectedNames.flatMap(name=>{const p=path.join(os.homedir(),'.config/agent-hub',name);return fs.existsSync(p)?[[name,createHash('sha256').update(fs.readFileSync(p)).digest('hex')]]:[];}));
const before=hashes();
const app=new DuolaWorkApp({dbPath:path.join(temp,'db'),filesDir:path.join(temp,'files'),autoImportAgentHub:true});
const member=app.db.listMembers().find(m=>m.driverKind==='acp-stdio'&&m.status==='ready');
assert.ok(member,'Configured local Gemini ACP member required for this proof');
const report:any={startedAt:new Date().toISOString(),scope:'isolated source fixture -> actual owner HTTP quote hydration -> real receiving driver',sourceDriver:'mock fixture',targetDriver:member.driverKind};
let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
try{
 browser=await chromium.launch({channel:process.env.DUOLAWORK_TEST_BROWSER||'chromium'});
 const page=await browser.newPage({viewport:{width:480,height:240}});
 await page.setContent('<html><body style="margin:0;background:white;display:flex;align-items:center;justify-content:center;gap:24px;height:240px;font:bold 36px Arial"><div style="width:100px;height:100px;background:#075cff"></div><span>QUOTE443</span></body></html>');
 const bytes=await page.screenshot();await browser.close();browser=undefined;
 app.db.upsertMember({id:'source',name:'Source fixture',platformId:'mock',driverKind:'mock',location:'local',status:'ready',statusMessage:'',config:{},capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
 const source=app.threads.createThread({title:'隔离来源',activeOwnerMemberId:'source'}),target=app.threads.createThread({title:'真实接收验收',activeOwnerMemberId:member.id});
 const image=app.space.saveChatImageBuffer({threadId:source.id,name:'QUOTE443.png',buffer:bytes,uploaderId:'owner'});
 const sourceBody='来源说明\n'+'这是引用背景。'.repeat(2500)+`\n![测试图](${image.url})\nSOURCE_TAIL_443`;
 const original=await app.threads.sendUserMessage({threadId:source.id,body:sourceBody});
 const driver=app.registry.getDriver(member.driverKind),run=driver.runTurn.bind(driver);
 driver.runTurn=async(input,onEvent)=>{report.input={imageCount:input.images?.length??0,imageSha256:input.images?.map(i=>createHash('sha256').update(Buffer.from(i.dataBase64,'base64')).digest('hex')),tailPresent:input.prompt.includes('SOURCE_TAIL_443')};return run(input,onEvent);};
 const {url}=await app.listen(0,'127.0.0.1');
 const response=await fetch(url+'/api/v2/threads/'+target.id+'/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({body:sourceBody.split('\n').map(l=>'> '+l).join('\n')+'\n\n请读取引用图片，回答图中文字和方块颜色，并原样输出引用正文的最后一行标记。只需简短回答，不用工具。',messageReferences:[{threadId:source.id,messageId:original.userMessage.id}],idempotencyKey:'live-quote-proof'})});
 const result=await response.json();assert.equal(response.status,200);assert.equal(result.agentMessage?.turnStatus,'completed');
 assert.equal(report.input.imageCount,1);assert.deepEqual(report.input.imageSha256,[createHash('sha256').update(bytes).digest('hex')]);assert.equal(report.input.tailPresent,true);
 const reply=String(result.agentMessage.body);assert.match(reply,/QUOTE443/i);assert.match(reply,/蓝|blue/i);assert.match(reply,/SOURCE_TAIL_443/);
 report.reply=reply;report.passed=true;
}catch(error){report.passed=false;report.error=(error as Error).message;throw error;}
finally{report.finishedAt=new Date().toISOString();report.protectedFilesUnchanged=JSON.stringify(before)===JSON.stringify(hashes());fs.writeFileSync(path.join(out,'live-receiver.json'),JSON.stringify(report,null,2));await browser?.close();await app.close();fs.rmSync(temp,{recursive:true,force:true});assert.equal(report.protectedFilesUnchanged,true);console.log(JSON.stringify(report,null,2));}
