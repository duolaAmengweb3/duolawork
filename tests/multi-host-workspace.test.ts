import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { DuolaWorkApp } from '../src/server/app.js';
import { HandoffEngine } from '../src/server/handoff.js';
import { NodeWorkspaceStages } from '../src/node-runner/workspace-stage.js';
import { WorkspaceLeases } from '../src/server/workspace-leases.js';
import { allowedWorkspaceDirectory, validateWorkspaceRoots } from '../src/node-runner/workspace-policy.js';
import { DuolaWorkNodeRunner } from '../src/node-runner/index.js';
import { MockDriver } from '../src/server/drivers/mock-driver.js';
import { writeWorkMateFile, getWorkMateStage } from '../src/server/workmate-workspace.js';
import { DuolaWorkDatabase } from '../src/server/db.js';

async function eventually(read:()=>boolean) {
  const until=Date.now()+10000;
  while(!read()) { if(Date.now()>until)throw new Error('Expected state did not arrive'); await new Promise(resolve=>setTimeout(resolve,10)); }
}

function fixture() {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-multi-workspace-')));
  const options={dbPath:path.join(root,'db'),filesDir:path.join(root,'files'),autoImportAgentHub:false,enableRemoteAccess:false};
  const app=new DuolaWorkApp(options);
  for(const id of ['one','two'])app.db.upsertMember({id,name:id,platformId:'fixture',driverKind:'mock',location:'local',status:'ready',statusMessage:'',config:{},
    capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
  const a=path.join(root,'A'),b=path.join(root,'B'),c=path.join(root,'C');
  for(const directory of [a,b,c])fs.mkdirSync(directory);
  const main=app.threads.createThread({title:'Workspace',activeOwnerMemberId:'one',workspacePath:a});
  return {app,root,a,b,c,main,options};
}

test('Mate inheritance, independent binding, explicit blank and restoration preserve the main conversation',async()=> {
  const {app,root,a,b,c,main}=fixture();
  try {
    const mate=app.workmates.create(main.id,{memberId:'two',title:'Mate'}).thread;
    assert.equal(app.db.workspaces.resolve(mate.id).source,'inherited_main');
    assert.equal(app.threads.getThread(mate.id)?.workspacePath,a);
    app.db.workspaces.set(main.id,'local','bound',b);
    assert.equal(app.threads.getThread(mate.id)?.workspacePath,b);
    app.db.workspaces.set(mate.id,'local','bound',c);
    app.db.workspaces.set(main.id,'local','bound',a);
    assert.equal(app.threads.getThread(mate.id)?.workspacePath,c);
    assert.equal(app.threads.getThread(main.id)?.workspacePath,a);
    app.db.workspaces.set(mate.id,'local','unbound',null);
    app.db.workspaces.set(main.id,'local','bound',b);
    assert.equal(app.threads.getThread(mate.id)?.workspacePath,null);
    app.db.workspaces.set(mate.id,'local','inherit',null);
    assert.equal(app.threads.getThread(mate.id)?.workspacePath,b);
    const {url}=await app.listen(0,'127.0.0.1');
    const response=await fetch(url+'/api/v2/threads/'+mate.id+'/workspace-directory',{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({memberId:'two',hostKey:'local',mode:'unbound'})});
    assert.equal(response.status,200);
    assert.equal(app.threads.getThread(main.id)?.workspacePath,b);
  } finally {await app.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('A → B → A restores the native session and its history cursor, survives reopening, and keeps scope keys distinct',async()=> {
  const {app,root,a,b,main,options}=fixture();
  let reopened:DuolaWorkApp|undefined;
  try {
    const seen:Array<{cwd:string;session:string}>=[];
    app.registry.mockDriver.handlers.set('one',async input=>{seen.push({cwd:input.cwd,session:input.nativeSessionId});return{text:'delivered'};});
    await app.threads.sendUserMessage({threadId:main.id,body:'request A'});
    app.db.workspaces.set(main.id,'local','bound',b);
    await app.threads.sendUserMessage({threadId:main.id,body:'request B'});
    app.db.workspaces.set(main.id,'local','bound',a);
    await app.threads.sendUserMessage({threadId:main.id,body:'back to A'});
    assert.notEqual(seen[0].session,seen[1].session);
    assert.equal(seen[0].session,seen[2].session);
    assert.deepEqual(seen.map(item=>item.cwd),[a,b,a]);
    reopened=new DuolaWorkApp(options);
    const handoff=new HandoffEngine(reopened.db);
    assert.equal(handoff.getCursor(main.id,'one')?.nativeSessionId,seen[0].session);
    reopened.db.workspaces.set(main.id,'local','bound',b);
    assert.equal(handoff.getCursor(main.id,'one')?.nativeSessionId,seen[1].session);
    reopened.db.workspaces.set(main.id,'local','unbound',null);
    assert.equal(handoff.getCursor(main.id,'one'),null);
  } finally {await reopened?.close();await app.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('Shared workspaces run directly on each bound directory and retain native sessions across A → B → A',async()=>{
  const {app,root,a,b,main}=fixture();
  try{
    const mate=app.workmates.create(main.id,{memberId:'two',title:'Shared Mate'}).thread;
    app.threads.appendSystemMessage({threadId:mate.id,authorKind:'agent',authorId:'two',body:'Shared participant'});
    fs.writeFileSync(path.join(a,'qa.txt'),'A');fs.writeFileSync(path.join(b,'qa.txt'),'B');
    const seen:Array<{cwd:string;session:string;value:string}>=[];
    app.registry.mockDriver.handlers.set('one',async input=>{seen.push({cwd:input.cwd,session:input.nativeSessionId,value:fs.readFileSync(path.join(input.cwd,'qa.txt'),'utf8')});return{text:'delivered'};});
    assert.ok(app.db.workspaces.shared(main.id,a,'local'));
    await app.threads.sendUserMessage({threadId:main.id,body:'Read A'});
    app.db.workspaces.set(main.id,'local','bound',b);
    await app.threads.sendUserMessage({threadId:main.id,body:'Read B'});
    app.db.workspaces.set(main.id,'local','bound',a);
    await app.threads.sendUserMessage({threadId:main.id,body:'Return A'});
    assert.deepEqual(seen.map(turn=>turn.value),['A','B','A']);
    assert.deepEqual(seen.map(turn=>turn.cwd),[a,b,a]);
    assert.notEqual(seen[0].session,seen[1].session);assert.equal(seen[0].session,seen[2].session);
    assert.equal(new HandoffEngine(app.db).getCursor(main.id,'one')?.nativeSessionId,seen[0].session);
  }finally{await app.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('Missing directories retain the binding, run in a blank workspace, and never describe the original project as present',async()=> {
  const {app,root,a,main}=fixture();
  try {
    fs.rmdirSync(a);
    const resolution=app.db.workspaces.resolve(main.id);
    assert.equal(resolution.compatibility,'root_unavailable');
    assert.equal(resolution.effectivePath,null);
    assert.equal(resolution.allBindings[0].workspacePath,a);
    app.registry.mockDriver.handlers.set('one',async input=>{
      assert.notEqual(input.cwd,a);
      assert.match(input.prompt,/尚未关联项目文件/);
      return{text:'可以继续讨论，项目文件暂未关联'};
    });
    const reply=await app.threads.sendUserMessage({threadId:main.id,body:'继续讨论'});
    assert.equal(reply.agentMessage.turnStatus,'completed');
  } finally {await app.close();fs.rmSync(root,{recursive:true,force:true});}
});

for(const git of [false,true])test('Node isolation preserves dirty state, same-file conflicts and restart drafts ('+(git?'Git':'plain')+')',async()=> {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-node-stage-')));
  const repo=path.join(root,'repo');fs.mkdirSync(repo);
  const file=path.join(repo,'same.txt');fs.writeFileSync(file,'original');
  if(git){execFileSync('git',['init','-q',repo]);execFileSync('git',['-C',repo,'add','.']);execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','base']);}
  fs.writeFileSync(file,'uncommitted baseline');
  fs.writeFileSync(path.join(repo,'untracked.txt'),'untracked baseline');
  const state=path.join(root,'state.sqlite'),stageRoot=path.join(root,'stages');
  const stages=new NodeWorkspaceStages(state);
  try {
    const [a,b]=await Promise.all([
      stages.prepare('a',repo,true,false,'A',stageRoot),stages.prepare('b',repo,true,false,'B',stageRoot)
    ]);
    assert.notEqual(a,b);
    for(const dir of [a,b]){assert.equal(fs.readFileSync(path.join(dir,'same.txt'),'utf8'),'uncommitted baseline');assert.equal(fs.readFileSync(path.join(dir,'untracked.txt'),'utf8'),'untracked baseline');}
    fs.writeFileSync(path.join(a,'same.txt'),'full A bytes');fs.writeFileSync(path.join(b,'same.txt'),'full B bytes');
    await Promise.all([stages.finish('a',true),stages.finish('b',true)]);
    const copies=fs.readdirSync(repo).filter(name=>name.startsWith('same.'));
    const results=copies.map(name=>fs.readFileSync(path.join(repo,name),'utf8'));
    assert.ok(results.includes('full A bytes')&&results.includes('full B bytes'));
    const draft=await stages.prepare('restart',repo,true,false,'draft',stageRoot);
    fs.writeFileSync(path.join(draft,'same.txt'),'recoverable draft');
    const recovered=new NodeWorkspaceStages(state);
    assert.equal(fs.readFileSync(path.join(draft,'same.txt'),'utf8'),'recoverable draft');
    await stages.finish('restart',false);
    assert.ok(recovered);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('A new participant waits for a direct writer before taking its baseline',async()=> {
  const leases=new WorkspaceLeases();
  const release=await leases.enter('root',false);
  let entered=false;
  const staged=leases.enter('root',true).then(release=>{entered=true;release();});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(entered,false);
  release();await staged;assert.equal(entered,true);
});

test('Node UI writes, private copies and recovered publications preserve shared access without changing local file policy',async()=> {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-node-access-')));
  const repo=path.join(root,'repo');fs.mkdirSync(repo);
  const state=path.join(root,'state.sqlite'),stageRoot=path.join(root,'managed');
  const stages=new NodeWorkspaceStages(state);
  const db=new DuolaWorkDatabase(state);
  try {
    writeWorkMateFile(repo,'local.txt',null,'local bytes','local');
    assert.equal(fs.statSync(path.join(repo,'local.txt')).mode & 0o777,0o600);
    writeWorkMateFile(repo,'shared.txt',null,'shared bytes','remote',undefined,true);
    assert.equal(fs.statSync(path.join(repo,'shared.txt')).mode & 0o660,0o660);
    fs.mkdirSync(path.join(repo,'nested'));fs.writeFileSync(path.join(repo,'nested','run.sh'),'original',{mode:0o700});
    const cwd=await stages.prepare('access',repo,true,false,'remote',stageRoot);
    assert.equal(fs.statSync(path.join(cwd,'local.txt')).mode & 0o660,0o660);
    assert.equal(fs.statSync(path.join(cwd,'nested')).mode & 0o770,0o770);
    assert.equal(fs.statSync(path.join(cwd,'nested','run.sh')).mode & 0o770,0o770);
    assert.equal(fs.statSync(path.join(repo,'local.txt')).mode & 0o777,0o600);
    assert.equal(fs.statSync(path.join(repo,'nested','run.sh')).mode & 0o777,0o700);
    fs.writeFileSync(path.join(cwd,'shared.txt'),'new bytes');fs.chmodSync(path.join(cwd,'shared.txt'),0o600);
    const recovered=getWorkMateStage(db,'access')!;
    const result=await recovered.publishAsync();
    assert.deepEqual(result.map(file=>file.path),['shared.txt']);
    assert.equal(fs.readFileSync(path.join(repo,'shared.txt'),'utf8'),'new bytes');
    assert.equal(fs.statSync(path.join(repo,'shared.txt')).mode & 0o660,0o660);
    await stages.finish('access',true);
  }finally{db.close();stages.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('Workspace policy accepts dot folders and rejects physical symlink escapes and sensitive roots',async()=> {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-workspace-policy-')));
  try {
    fs.mkdirSync(path.join(root,'.github'));
    fs.symlinkSync(os.homedir(),path.join(root,'escape'),'junction');
    assert.equal(await allowedWorkspaceDirectory([root],path.join(root,'.github')),path.join(root,'.github'));
    await assert.rejects(allowedWorkspaceDirectory([root],path.join(root,'escape')));
    await assert.rejects(validateWorkspaceRoots(['/']));
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('Remote RPCs run simultaneous writers directly on root, expose explicit conflicts, persist root edits and keep chat working after revocation',async()=> {
  const {app,root,a,b}=fixture();
  let runner:DuolaWorkNodeRunner|undefined;
  try {
    const {url}=await app.listen(0,'127.0.0.1');
    const request=async(endpoint:string,method='GET',body?:unknown,expected=200)=>{
      const response=await fetch(url+'/api/v2'+endpoint,{method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
      const data=await response.json();assert.equal(response.status,expected,JSON.stringify(data));return data;
    };
    const {code}=await request('/nodes/pair-code','POST',{name:'Workspace fixture',kind:'cloud'},201);
    const {node,nodeToken}=await request('/nodes/pair','POST',{code,name:'Workspace fixture',kind:'cloud',platform:process.platform},201);
    const configPath=path.join(root,'node.json');
    const members=['remote-a','remote-b'].map(id=>({id,name:id,platformId:'fixture',localDriverKind:'mock' as const}));
    fs.writeFileSync(configPath,JSON.stringify({nodeToken,members,customValue:'preserved'}),{mode:0o600});
    const mock=new MockDriver();
    runner=new DuolaWorkNodeRunner({serverUrl:url,nodeToken,kind:'cloud',name:'Workspace fixture',members,
      allowWorkspaceBrowse:true,allowedWorkspaceRoots:[a],configPath,outboxPath:path.join(root,'outbox.json'),
      managedWorkspaceRoot:path.join(root,'managed'),mockDriver:mock});
    await runner.start();
    await eventually(()=>app.nodeHub.isNodeOnline(node.id)&&Boolean(app.db.getMember('remote-b')));
    const main=app.threads.createThread({title:'远端项目',activeOwnerMemberId:'remote-a',workspacePath:a,workspaceNodeId:node.id});
    mock.handlers.set('remote-a',async input=>{assert.equal(input.cwd,a);return{text:'直接使用原目录'};});
    await app.threads.sendUserMessage({threadId:main.id,body:'单会话'});
    const mate=app.workmates.create(main.id,{title:'并发写作',memberId:'remote-b'}).thread;
    fs.writeFileSync(path.join(a,'same.txt'),'uncommitted source');
    let aDone!:()=>void,bDone!:()=>void;
    const aGate=new Promise<void>(resolve=>{aDone=resolve;}),bGate=new Promise<void>(resolve=>{bDone=resolve;});
    const cwds:string[]=[];
    for(const [id,file,value,gate] of [['remote-a','a.txt','all A bytes',aGate],['remote-b','b.txt','all B bytes',bGate]] as const) {
      mock.handlers.set(id,async input=>{
        cwds.push(input.cwd);
        assert.equal(input.cwd,a);
        assert.equal(fs.readFileSync(path.join(input.cwd,'same.txt'),'utf8'),'uncommitted source');
        fs.writeFileSync(path.join(input.cwd,file),value);
        await gate;
        return{text:'已完成共享写入'};
      });
    }
    const first=app.threads.sendUserMessage({threadId:main.id,body:'并发写 A'});
    const second=app.threads.sendUserMessage({threadId:mate.id,body:'并发写 B'});
    await eventually(()=>cwds.length===2);
    assert.deepEqual(cwds,[a,a]);
    aDone();await first;bDone();await second;
    assert.equal(fs.readFileSync(path.join(a,'a.txt'),'utf8'),'all A bytes');
    assert.equal(fs.readFileSync(path.join(a,'b.txt'),'utf8'),'all B bytes');
    assert.equal(fs.existsSync(path.join(root,'managed','stages')),false);
    const baseline=await request('/threads/'+main.id+'/workmates/file?path='+encodeURIComponent('same.txt'));
    await request('/threads/'+main.id+'/workmates/file','POST',{path:'same.txt',baseSha256:baseline.baseSha256,content:'all A bytes'});
    await request('/threads/'+mate.id+'/workmates/file','POST',{path:'same.txt',baseSha256:'stale-sha',content:'all B bytes'});
    const [conflict]=app.workmates.workspaceConflicts(main.id);
    assert.equal(conflict.originalPath,'same.txt');
    const comparison=await request('/threads/'+main.id+'/workmates/file?conflict='+encodeURIComponent(conflict.path));
    assert.equal(comparison.current.content,'all A bytes');
    assert.equal(comparison.proposed.content,'all B bytes');
    await request('/threads/'+main.id+'/workmates/file','POST',{path:'same.txt',baseSha256:comparison.current.baseSha256,content:'merged A and B',conflictPath:conflict.path});
    assert.equal(app.workmates.workspaceConflicts(main.id).length,0);
    assert.equal(fs.readFileSync(path.join(a,'same.txt'),'utf8'),'merged A and B');
    const settings=await request('/nodes/'+node.id+'/workspace-roots','PATCH',{allowedWorkspaceRoots:[a,b],allowWorkspaceBrowse:true});
    assert.ok(settings);
    const persisted=JSON.parse(fs.readFileSync(configPath,'utf8'));
    assert.deepEqual(persisted.allowedWorkspaceRoots,[a,b]);assert.equal(persisted.nodeToken,nodeToken);assert.equal(persisted.customValue,'preserved');
    const made=await request('/threads/'+main.id+'/workspace-directory/mkdir','POST',{memberId:'remote-a',hostKey:node.id,parentPath:a,name:'新文件夹'},201);
    assert.equal(made.path,path.join(a,'新文件夹'));
    const directories=await request('/threads/'+main.id+'/workspace-directory?path='+encodeURIComponent(a));
    assert.equal(directories.entries.find((entry:any)=>entry.name==='新文件夹')?.accessible,true);
    await request('/nodes/'+node.id+'/workspace-roots','PATCH',{allowedWorkspaceRoots:['/'],allowWorkspaceBrowse:true},400);
    const claims=app.sandbox.issueScopedToken({principalKind:'thread_owner',memberId:'remote-a',threadId:main.id,
      attemptId:app.threads.listMessages(main.id).findLast(message=>message.attemptId)!.attemptId!,allowedArtifactIds:[],toolPolicy:'duolabase_full'});
    const denied=await fetch(url+'/api/v2/nodes/'+node.id+'/workspace-roots',{method:'PATCH',headers:{Authorization:'Bearer '+claims.token,'Content-Type':'application/json'},body:JSON.stringify({allowedWorkspaceRoots:[a],allowWorkspaceBrowse:true})});
    assert.equal(denied.status,403);
    app.sandbox.revokeToken(claims.token);
    await request('/nodes/'+node.id+'/workspace-roots','PATCH',{allowedWorkspaceRoots:[b],allowWorkspaceBrowse:true});
    assert.equal(app.db.workspaces.resolve(main.id).compatibility,'root_unavailable');
    mock.handlers.set('remote-a',async input=>{assert.notEqual(input.cwd,a);assert.match(input.cwd,/scratch/);return{text:'聊天继续正常交付'};});
    assert.equal((await app.threads.sendUserMessage({threadId:main.id,body:'继续讨论'})).agentMessage.turnStatus,'completed');
  }finally{await runner?.close();await app.close();fs.rmSync(root,{recursive:true,force:true});}
});
