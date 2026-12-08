import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {DuolaWorkApp} from '../src/server/app.js';

test('Codex retains a native workspace session while each turn receives a new private copy',async()=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-codex-stage-'))),command=path.join(root,'codex.cjs');
 fs.writeFileSync(command,`#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const root=${JSON.stringify(root)},send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const{id,method,params}=JSON.parse(line);if(id==null)return;
 if(method==='thread/start'){const thread=randomUUID();fs.writeFileSync(path.join(root,thread),String(process.pid));return send({id,result:{thread:{id:thread}}});}
 if(method==='thread/resume'){
  const file=path.join(root,params.threadId);let owner;try{owner=Number(fs.readFileSync(file,'utf8'));process.kill(owner,0);}catch{owner=0;}
  if(owner&&owner!==process.pid)return send({id,error:{code:-32000,message:'Native session is owned by a live RPC client'}});
  fs.writeFileSync(file,String(process.pid));return send({id,result:{thread:{id:params.threadId}}});
 }
 if(method==='turn/start'){
  const turn=randomUUID(),threadId=params.threadId,text=fs.readFileSync(path.join(params.cwd,'qa.txt'),'utf8');
  fs.appendFileSync(path.join(root,'cwds'),params.cwd+'\\n');send({id,result:{turn:{id:turn}}});
  send({method:'item/completed',params:{threadId,turnId:turn,item:{type:'agentMessage',id:'final',phase:'final_answer',text}}});
  return send({method:'turn/completed',params:{threadId,turn:{id:turn,status:'completed'}}});
 }
 send({id,result:{}});
});`,{mode:0o700});
 const app=new DuolaWorkApp({dbPath:path.join(root,'db'),filesDir:path.join(root,'files'),autoImportAgentHub:false,enableRemoteAccess:false});
 try{
  app.db.upsertMember({id:'codex',name:'Codex',platformId:'codex',driverKind:'codex-app-server',location:'local',config:{command},status:'ready',statusMessage:'',
   capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
  const a=path.join(root,'A'),b=path.join(root,'B');for(const[value,dir]of[['A',a],['B',b]]){fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'qa.txt'),value);}
  const main=app.threads.createThread({title:'Workspace',activeOwnerMemberId:'codex',workspacePath:a});
  const mate=app.workmates.create(main.id,{memberId:'codex',title:'Mate'}).thread;
  app.threads.appendSystemMessage({threadId:mate.id,authorKind:'agent',authorId:'codex',body:'Shared participant'});
  const turns=[];
  for(const dir of[a,b,a]){app.db.workspaces.set(main.id,'local','bound',dir);turns.push((await app.threads.sendUserMessage({threadId:main.id,body:'Read qa.txt'})).agentMessage);}
  assert.deepEqual(turns.map(turn=>turn.body),['A','B','A']);
  const attempts=turns.map(turn=>app.registry.listAttempts({threadId:main.id}).find(attempt=>attempt.id===turn.attemptId)!);
  assert.equal(attempts[0].nativeSessionId,attempts[2].nativeSessionId);assert.notEqual(attempts[0].nativeSessionId,attempts[1].nativeSessionId);
  const cwds=fs.readFileSync(path.join(root,'cwds'),'utf8').trim().split('\n');
  assert.notEqual(cwds[0],a);assert.notEqual(cwds[0],cwds[2]);
 }finally{await app.close();fs.rmSync(root,{recursive:true,force:true});}
});
