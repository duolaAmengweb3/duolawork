import {THREAD_READ_NAMES} from '../src/server/thread-tools.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {ClaudeCliDriver} from '../src/server/drivers/claude-cli-driver.js';
import {DuolaWorkApp} from '../src/server/app.js';
import type {MemberRecord,PermissionMode} from '../src/shared/types.js';

const protocol=String.raw`
import readline from 'node:readline';import fs from 'node:fs';
const args=process.argv.slice(2);let turns=0;let held=false;const pending=new Map();
const sid=args[args.indexOf('--session-id')+1]||args[args.indexOf('--resume')+1];
const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
fs.appendFileSync('launches',JSON.stringify({pid:process.pid,args})+'\n');
const result=text=>send({type:'result',session_id:sid,result:text,num_turns:1,usage:{input_tokens:2,cache_read_input_tokens:1,output_tokens:1}});
for await(const line of readline.createInterface({input:process.stdin})){
 const frame=JSON.parse(line);
 if(frame.type==='control_request'){send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:{}}});continue;}
 if(frame.type==='control_response'){
  const request=pending.get(frame.response.request_id);if(!request)continue;pending.delete(frame.response.request_id);
  const allowed=frame.response.response?.behavior==='allow';fs.writeFileSync('last-decision',JSON.stringify(frame.response.response));
  if(allowed)fs.writeFileSync(request.file,'allowed');result(allowed?'Allowed':'Denied');continue;
 }
 if(frame.type!=='user')continue;send(frame);const text=frame.message.content[0].text;turns++;
 if(text==='hold'){held=true;setTimeout(()=>result('First result'),180);continue;}
 if(held){setTimeout(()=>result('Followup: '+text),250);continue;}
 if(text==='plain'){result('Turn '+turns);continue;}
 const command=text==='command';const file=text==='outside'?'../outside.txt':command?'command-ran.txt':'edited.txt';
 const id='permission-'+turns;pending.set(id,{file});send({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:command?'Bash':'Write',
  input:command?{command:'printf command > command-ran.txt'}:{file_path:new URL(file,'file://'+process.cwd()+'/').pathname,content:'allowed'}}});
}
`;
async function setup(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-claude-stream-'));const cwd=path.join(root,'repo');await fs.mkdir(cwd);
 const binary=path.join(root,'claude');await fs.writeFile(binary,'#!'+process.execPath+'\n'+protocol,{mode:0o700});
 const member:MemberRecord={id:'claude-fixture',name:'Claude fixture',platformId:'claude-code',driverKind:'claude-cli',location:'local',config:{command:binary},
  capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:3},status:'ready',statusMessage:'',createdAt:'',updatedAt:''};
 const driver=new ClaudeCliDriver();
 const binding=(permissionMode:PermissionMode)=>({member,cwd,scopeKey:permissionMode,permissionMode});
 const turn=async(permissionMode:PermissionMode,prompt:string,onApproval?:any,readOnly=false)=>{
  const context=binding(permissionMode);const ensured=await driver.ensureSession({...context,readOnly});
  return driver.runTurn({...context,...ensured,readOnly,attemptId:randomUUID(),prompt,onApproval});
 };
 return{root,cwd,member,driver,binding,turn,close:async()=>{await driver.close();await fs.rm(root,{recursive:true,force:true});}};
}
test('Claude keeps one process across turns, streams both directions and waits for a steered follow-up',async()=>{
 const fixture=await setup();const{driver,binding,cwd}=fixture;
 try {
  const context=binding('full_access');const session=await driver.ensureSession(context);
  const first=await driver.runTurn({...context,...session,attemptId:'one',prompt:'plain'});assert.equal(first.text,'Turn 1');
  const second=await driver.runTurn({...context,nativeSessionId:first.nativeSessionId,bridgeMeta:first.bridgeMeta,attemptId:'two',prompt:'plain'});assert.equal(second.text,'Turn 2');
  assert.equal((await fs.readFile(path.join(cwd,'launches'),'utf8')).trim().split('\n').length,1);
  const running=driver.runTurn({...context,nativeSessionId:first.nativeSessionId,bridgeMeta:first.bridgeMeta,attemptId:'hold',prompt:'hold'});
  await delay(50);assert.equal(await driver.steerTurn(fixture.member,{id:'hold'} as any,'Use the new requirement','steer-1'),'steered');
  const result=await running;assert.match(result.text,/new requirement/);assert.equal(result.providerUsage.modelRequests,2);
 }finally{await fixture.close();}
});
test('Claude routes approval and session allowance through stdin and denies a missing or rejected confirmation',async()=>{
 const fixture=await setup();try{
  const{turn,cwd}=fixture;let asked=0;
  const approved=await turn('approval_required','edit',async(request:any)=>{asked++;assert.equal(request.kind,'file_change');return'allow_session';});assert.equal(approved.text,'Allowed');
  assert.equal(await fs.readFile(path.join(cwd,'edited.txt'),'utf8'),'allowed');await fs.rm(path.join(cwd,'edited.txt'));
  const denied=await turn('approval_required','command',async()=>{asked++;return'deny';});assert.equal(denied.text,'Denied');
  await assert.rejects(fs.access(path.join(cwd,'command-ran.txt')));assert.equal(asked,2);
  const missing=await turn('approval_required','edit');assert.equal(missing.text,'Denied');await assert.rejects(fs.access(path.join(cwd,'edited.txt')));
 }finally{await fixture.close();}
});
test('Claude auto edits accept only workspace writes, commands and outside edits require confirmation, and read-only denies writes',async()=>{
 const fixture=await setup();try{
  const{turn,cwd,root}=fixture;let asked=0;const ask=async()=>{asked++;return'deny';};
  await turn('auto_accept_edits','edit',ask);assert.equal(asked,0);await fs.rm(path.join(cwd,'edited.txt'));
  await turn('auto_accept_edits','command',ask);assert.equal(asked,1);await assert.rejects(fs.access(path.join(cwd,'command-ran.txt')));
  await turn('auto_accept_edits','outside',ask);assert.equal(asked,2);await assert.rejects(fs.access(path.join(root,'outside.txt')));
  await turn('read_only','edit',()=>{throw Error('Read-only must not ask to write');});await assert.rejects(fs.access(path.join(cwd,'edited.txt')));
  const calls=(await fs.readFile(path.join(cwd,'launches'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(calls.some(call=>call.args.includes('Read,Glob,Grep,WebFetch,WebSearch')));
 }finally{await fixture.close();}
});
test('A Plan is read-only, stores structured questions and executes only once after an explicit approval',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-plan-'));
 const app=new DuolaWorkApp({dbPath:path.join(root,'db'),autoImportAgentHub:false});
 app.db.upsertMember({id:'m',name:'Fixture',platformId:'codex',location:'local',driverKind:'mock',config:{},status:'ready',statusMessage:'',capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
 let executed=0;app.registry.mockDriver.handlers.set('m',async input=>{
  if(input.readOnly){assert.ok(input.dynamicTools?.some(tool=>tool.name==='submit_plan'));assert.ok(input.dynamicTools?.every(tool=>tool.name==='submit_plan'||THREAD_READ_NAMES.has(tool.name)));
   await assert.rejects(input.onToolCall!('space_save_document',{title:'No write',content:'No'}),/只读/);
   await input.onToolCall!('submit_plan',{summary:'Update the page',steps:[{title:'Build the layout'},{title:'Verify on mobile'}],questions:[{id:'color',question:'Which theme?',options:['Light','Dark']}]});
   return{text:''};
  }executed++;return{text:'Executed approved plan'};
 });
 try {
  const thread=app.threads.createThread({title:'Plan',activeOwnerMemberId:'m',permissionMode:'auto_accept_edits',interactionMode:'plan'});
  const planned=await app.threads.sendUserMessage({threadId:thread.id,body:'Plan this change'});assert.equal(executed,0);assert.ok(planned.agentMessage.plan);
  assert.equal(app.threads.getThread(thread.id)?.permissionMode,'auto_accept_edits');
  assert.throws(()=>app.threads.approvePlan(thread.id,{messageId:planned.agentMessage.id}),/回答/);
  const request={messageId:planned.agentMessage.id,answers:{color:'Light'}};
  const [first,second]=await Promise.all([app.threads.approvePlan(thread.id,request),app.threads.approvePlan(thread.id,request)]);
  assert.equal(first.agentMessage.id,second.agentMessage.id);assert.equal(executed,1);
  assert.equal(app.threads.getThread(thread.id)?.interactionMode,'default');assert.equal(app.threads.getThread(thread.id)?.permissionMode,'auto_accept_edits');
  assert.ok(app.threads.getMessage(planned.agentMessage.id)?.plan?.approvedAt);
 }finally{await app.close();await fs.rm(root,{recursive:true,force:true});}
});
