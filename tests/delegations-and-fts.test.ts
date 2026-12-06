import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DuolaWorkApp } from '../src/server/app.js';
import { workspaceGuidance } from '../src/server/workspace-guidance.js';
const exec=promisify(execFile);
async function fixture(){const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-orchestration-'));const app=new DuolaWorkApp({dbPath:path.join(root,'db'),autoImportAgentHub:false,worktreesRoot:path.join(root,'worktrees')});app.db.setSetting('duolabase',{enabled:false});
 app.db.upsertMember({id:'m',name:'Orchestration fixture',platformId:'codex',location:'local',driverKind:'mock',config:{},status:'ready',statusMessage:'',capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:6}});
 const parent=app.threads.createThread({title:'迁移验收',activeOwnerMemberId:'m',workspacePath:root});return {root,app,parent,close:async()=>{if(app.db.sqlite.isOpen)await app.close();await fs.rm(root,{recursive:true,force:true});}};}
async function poll(check:()=>boolean,timeout=5000){const deadline=Date.now()+timeout;while(!check()){if(Date.now()>deadline)throw Error('Expected state did not settle');await delay(15);}}

test('FTS5 backfills, updates messages and titles, deletes, searches Chinese/English and bounds 20k-message queries below 50ms',async()=>{
 const f=await fixture();try{const {app,parent}=f;const statement=app.db.sqlite.prepare(`INSERT INTO v2_thread_messages(id,thread_id,seq,author_kind,author_id,body,created_at,updated_at) VALUES(?,?,?,'user','owner',?,?,?)`);
 const now=new Date().toISOString();app.db.inTransaction(()=>{for(let i=1;i<=20000;i++)statement.run('search-'+i,parent.id,i,i===12345?'连接断线回放 acceptance_unique':'普通历史记录 memory sample '+i,now,now);});
 const start=performance.now();const english=app.search.search({query:'acceptance_unique'}).results;const chinese=app.search.search({query:'断线回放'}).results;const elapsed=performance.now()-start;
 assert.equal(english[0].messageId,'search-12345');assert.equal(chinese[0].messageId,'search-12345');assert.equal(app.search.search({query:'回放'}).results[0].messageId,'search-12345');assert.ok(elapsed<50,'Search latency '+elapsed+' ms');console.log('FTS 20,000-message English+Chinese latency:',elapsed.toFixed(2),'ms');
 app.db.sqlite.prepare('UPDATE v2_thread_messages SET body=? WHERE id=?').run('新的独立结果 updated_unique','search-12345');assert.equal(app.search.search({query:'acceptance_unique'}).results.length,0);assert.equal(app.search.search({query:'独立结果'}).results.length,1);
 app.threads.updateThread(parent.id,{title:'新的检索标题'});assert.ok(app.search.search({query:'新的检索标题'}).results.length>0);
 app.db.sqlite.prepare('DELETE FROM v2_thread_messages WHERE id=?').run('search-12345');assert.equal(app.search.search({query:'updated_unique'}).results.length,0);
 const oldWriter=new DatabaseSync(path.join(f.root,'db'));oldWriter.prepare('UPDATE v2_thread_messages SET body=? WHERE id=?').run('回滚兼容 sql_writer_unique','search-20000');oldWriter.close();assert.ok(app.search.search({query:'sql_writer_unique'}).results.length>0);
 app.db.sqlite.exec('DELETE FROM v2_thread_messages_fts');app.db.setSetting('search.fts-version',0);await app.close();
 const reopened=new DuolaWorkApp({dbPath:path.join(f.root,'db'),autoImportAgentHub:false});try{assert.ok(reopened.search.search({query:'memory sample 19999'}).results.length>0);}finally{await reopened.close();}
 }finally{await f.close();}
});

test('Delegations reserve exactly three slots, reject recursive launches and permission escalation, and issue all native stops below one second',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);try{
 f.app.registry.mockDriver.handlers.set('m',async()=>{await gate;return {text:'slow complete'};});
 const tasks:any[]=[];for(let i=0;i<3;i++)tasks.push(await f.app.delegations.delegate(f.parent.id,{task:'Slow '+i,clientRequestId:'slot-'+i}));
 assert.equal((await f.app.delegations.delegate(f.parent.id,{task:'fourth'}) as any).code,'concurrency_limit');
 assert.equal((await f.app.delegations.delegate(f.parent.id,{task:'same',clientRequestId:'slot-0'}) as any).taskId,tasks[0].taskId);
 for(const task of tasks){assert.equal(f.app.threadTools.tools(task.childThreadId).some(tool=>tool.name==='delegate_task'||tool.name==='thread_launch'),false);await assert.rejects(f.app.delegations.delegate(task.childThreadId,{task:'nested'}),/子任务/);}
 await poll(()=>tasks.every(task=>Boolean(f.app.threads.activeTurnMessage(task.childThreadId))));
 const {url}=await f.app.listen(0);const start=performance.now();const response=await fetch(url+'/api/v2/threads/'+f.parent.id+'/delegations/cancel-all',{method:'POST'});const body=await response.json();
 assert.equal(response.status,202);assert.equal(body.stopRequested,3);assert.ok(performance.now()-start<1000);await poll(()=>f.app.delegations.list(f.parent.id).every(task=>task.status==='canceled'&&!task.stopPending));
 for(const task of tasks)assert.equal(f.app.threads.activeTurnMessage(task.childThreadId),null);
 f.app.threads.updateThread(f.parent.id,{permissionMode:'read_only'});await assert.rejects(f.app.delegations.delegate(f.parent.id,{task:'escalate',permissionMode:'full_access'}),/不能高于/);
 assert.throws(()=>f.app.delegations.setLimit(7),/1 到 6/);f.app.delegations.setLimit(1);assert.equal(f.app.delegations.limit(),1);
 }finally{release();await delay(30);await f.close();}
});

test('Async worktree children return structured outputs once, wake their parent, enforce schemas and retain isolated branches',async()=>{
 const f=await fixture();try{
 await exec('git',['init','-q'],{cwd:f.root});await exec('git',['config','user.name','Acceptance'],{cwd:f.root});await exec('git',['config','user.email','acceptance@localhost'],{cwd:f.root});await fs.writeFile(path.join(f.root,'base.txt'),'base\n');await exec('git',['add','base.txt'],{cwd:f.root});await exec('git',['commit','-qm','base'],{cwd:f.root});
 let parentCalls=0;f.app.registry.mockDriver.handlers.set('m',async input=>{
  if(input.scopeKey.includes(f.parent.id)){parentCalls++;return {text:'Parent integrated'};}
  assert.equal(input.dynamicTools?.some(tool=>tool.name==='delegate_task'),false);
  assert.equal((await input.onToolCall!('submit_output',{output:{count:'wrong'}}) as any).ok,false);
  assert.equal((await input.onToolCall!('submit_output',{output:{count:1}}) as any).ok,true);
  await fs.writeFile(path.join(input.cwd,'result.txt'),'isolated\n');return {text:''};
 });
 const schema={type:'object',properties:{count:{type:'integer'}},required:['count'],additionalProperties:false};
 const [a,b]=await Promise.all([f.app.delegations.delegate(f.parent.id,{task:'Frontend',isolation:'worktree',outputSchema:schema}),f.app.delegations.delegate(f.parent.id,{task:'Tests',isolation:'worktree',outputSchema:schema})]) as any[];
 await poll(()=>f.app.delegations.list(f.parent.id).every(task=>task.status==='completed'),10000);await poll(()=>parentCalls===2);
 const tasks=f.app.delegations.list(f.parent.id);assert.notEqual(tasks[0].worktreePath,tasks[1].worktreePath);assert.deepEqual(tasks.map(task=>task.output),[{count:1},{count:1}]);
 assert.equal(f.app.db.sqlite.prepare("SELECT count(*) AS n FROM v2_thread_queue WHERE thread_id=? AND client_request_id LIKE 'delegation-result:%'").get(f.parent.id)!.n,2);
 assert.equal((await fs.readdir(f.root)).includes('result.txt'),false);assert.equal(a.parentThreadId,f.parent.id);assert.equal(b.parentThreadId,f.parent.id);
 }finally{await f.close();}
});

test('Thread tools preserve read-only scope, page long messages without loss, fork, send and merge context without duplicate queue entries',async()=>{
 const f=await fixture();try{f.app.registry.mockDriver.handlers.set('m',async()=>({text:'A useful summary'}));await f.app.threads.sendUserMessage({threadId:f.parent.id,body:'fork anchor'});
 const long='长消息'.repeat(20000);const message=f.app.threads.listMessages(f.parent.id)[0];f.app.db.sqlite.prepare('UPDATE v2_thread_messages SET body=? WHERE id=?').run(long,message.id);
 const call=(name:string,args:any={},mode:any='full_access')=>f.app.threadTools.tool(f.parent.id,name,args,mode);
 const first:any=await call('thread_read',{threadId:f.parent.id,limit:1,maxChars:1000},'read_only');const next:any=await call('thread_read',{threadId:f.parent.id,fromSeq:first.nextSeq,textOffset:first.nextTextOffset,maxChars:1000,limit:1},'read_only');
 assert.equal(first.messages[0].body+next.messages[0].body,long.slice(0,2000));await assert.rejects(call('thread_launch',{body:'should block'},'read_only'),/没有/);
 const fork:any=await call('thread_transfer',{action:'fork',messageId:message.id,title:'Fork'});assert.notEqual(fork.thread.id,f.parent.id);assert.equal(f.app.delegations.isChild(fork.thread.id),true);
 const one:any=await call('thread_send',{threadId:fork.thread.id,body:'Continue',clientRequestId:'one'});const two:any=await call('thread_send',{threadId:fork.thread.id,body:'Continue',clientRequestId:'one'});assert.equal(one.queueId,two.queueId);
 await poll(()=>!f.app.threads.activeTurnMessage(fork.thread.id));
 const merged:any=await f.app.threadTools.tool(fork.thread.id,'thread_transfer',{action:'merge_back',summary:'Finished'},'full_access');assert.equal(merged.threadId,f.parent.id);
 }finally{await f.close();}
});

test('T3 importer reads real projection schema without source writes, supports dry-run, repeats idempotently and creates searchable archives',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-t3-import-'));try{const source=path.join(root,'source.sqlite');const target=path.join(root,'target.sqlite');const native=new DatabaseSync(source);
 native.exec(`CREATE TABLE projection_projects(project_id TEXT,title TEXT);INSERT INTO projection_projects VALUES('p','T3 project');
 CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,project_id TEXT,title TEXT,created_at TEXT,deleted_at TEXT);
 INSERT INTO orchestration_v2_projection_threads VALUES('t','p','Imported thread','2026-01-01',NULL);
 CREATE TABLE orchestration_v2_projection_messages(message_id TEXT,thread_id TEXT,role TEXT,created_at TEXT,payload_json TEXT,search_text TEXT);`);
 native.prepare('INSERT INTO orchestration_v2_projection_messages VALUES(?,?,?,?,?,?)').run('message','t','user','2026-01-01',JSON.stringify({text:'跨会话归档 searchable history'}),'跨会话归档 searchable history');native.close();
 const before=createHash('sha256').update(await fs.readFile(source)).digest('hex');const cli=path.resolve('scripts/import-t3-archive.mjs');
 const dry=JSON.parse((await exec(process.execPath,[cli,'--source',source,'--target',target,'--dry-run'])).stdout);assert.equal(dry.messages,1);await assert.rejects(fs.stat(target));
 const first=JSON.parse((await exec(process.execPath,[cli,'--source',source,'--target',target])).stdout);const second=JSON.parse((await exec(process.execPath,[cli,'--source',source,'--target',target])).stdout);assert.equal(first.imported,1);assert.equal(second.unchanged,1);
 assert.equal(createHash('sha256').update(await fs.readFile(source)).digest('hex'),before);assert.equal((await fs.readdir(root)).includes('source.sqlite-wal'),false);
 const app=new DuolaWorkApp({dbPath:target,autoImportAgentHub:false});try{const result=app.search.search({query:'跨会话归档'}).results[0];assert.equal(result.kind,'archive');assert.equal(app.search.archive(String(result.threadId))!.messages.length,1);}finally{await app.close();}
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('Workspace compatibility retains AGENTS and a skill index for Claude/ACP and lets Codex load its native conventions',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-skill-compat-'));try{await fs.writeFile(path.join(root,'AGENTS.md'),'Use project conventions.');await fs.mkdir(path.join(root,'.agents/skills/design'),{recursive:true});await fs.writeFile(path.join(root,'.agents/skills/design/SKILL.md'),'Design guidance');
 for(const driver of ['claude-cli','acp-stdio'] as const){const guide=workspaceGuidance(root,driver);assert.match(guide,/Use project conventions/);assert.match(guide,/.agents\/skills\/design\/SKILL.md/);}
 assert.equal(workspaceGuidance(root,'codex-app-server'),'');
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('Completed results survive a restart and wake a restored parent exactly once',async()=>{
 const f=await fixture();let restarted:DuolaWorkApp|undefined;
 try{f.app.registry.mockDriver.handlers.set('m',async()=>({text:'Persisted result'}));f.app.threads.updateThread(f.parent.id,{status:'archived'});
  // Reserve while active, then archive before the asynchronous result arrives.
  f.app.threads.updateThread(f.parent.id,{status:'active'});let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
  f.app.registry.mockDriver.handlers.set('m',async()=>{await gate;return {text:'Persisted result'};});
  const task:any=await f.app.delegations.delegate(f.parent.id,{task:'Recovery test'});f.app.threads.updateThread(f.parent.id,{status:'archived'});release();
  await poll(()=>f.app.delegations.status(f.parent.id,task.taskId).status==='completed');assert.equal(f.app.db.sqlite.prepare('SELECT notified_at FROM v2_delegations WHERE id=?').get(task.taskId)!.notified_at,null);
  await f.app.close();restarted=new DuolaWorkApp({dbPath:path.join(f.root,'db'),autoImportAgentHub:false});restarted.threads.updateThread(f.parent.id,{status:'active'});
  await poll(()=>Boolean(restarted!.db.sqlite.prepare('SELECT notified_at FROM v2_delegations WHERE id=?').get(task.taskId)!.notified_at));
  restarted.threads.updateThread(f.parent.id,{title:'Restored'});assert.equal(restarted.db.sqlite.prepare("SELECT count(*) AS n FROM v2_thread_queue WHERE thread_id=? AND client_request_id=?").get(f.parent.id,'delegation-result:'+task.taskId)!.n,1);
 }finally{await restarted?.close();await f.close();}
});

test('Delegations expose only agents that can access the selected workspace',async()=>{
 const f=await fixture();try{
 f.app.db.upsertMember({id:'remote',name:'Other computer',platformId:'codex',location:'cloud-node',nodeId:'different-node',driverKind:'remote-node',config:{},status:'ready',statusMessage:'',capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:3}});
 assert.equal(f.app.delegations.capabilities(f.parent.id).members.some(member=>member.id==='remote'),false);
 await assert.rejects(f.app.delegations.delegate(f.parent.id,{task:'Wrong filesystem',memberId:'remote'}),/无法访问此工作区/);
 assert.equal(f.app.delegations.list(f.parent.id).length,0);
 }finally{await f.close();}
});

test('Canceling a delegated child thread disables its active PR watch', async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  try {
    f.app.registry.mockDriver.handlers.set('m', async () => {
      await gate;
      return { text: 'done' };
    });
    const task: any = await f.app.delegations.delegate(f.parent.id, { task: 'Work with PR watch' });
    const now = new Date().toISOString();
    f.app.db.sqlite.prepare(
      `INSERT INTO v2_thread_pull_requests(id,thread_id,repository,number,url,last_known_state,watch_until,created_at,updated_at)
       VALUES('pr_watch_child',?,'owner/repo',42,'https://github.com/owner/repo/pull/42','open','checks',?,?)`
    ).run(task.childThreadId, now, now);

    f.app.delegations.cancel(f.parent.id, task.taskId);
    const watchRow = f.app.db.sqlite
      .prepare("SELECT watch_until FROM v2_thread_pull_requests WHERE id = 'pr_watch_child'")
      .get() as { watch_until: string } | undefined;
    assert.equal(watchRow?.watch_until, 'off');
  } finally {
    release();
    await delay(30);
    await f.close();
  }
});
