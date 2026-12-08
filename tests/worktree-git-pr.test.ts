import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DuolaWorkApp} from '../src/server/app.js';
import {gitCommit,gitStage,gitPush,gitPull,gitLog,gitWorkspaceStatus} from '../src/server/git-workspace.js';
import {ensureWorkspaceProject,updateProject} from '../src/server/projects.js';
import {stageWorkMateWorkspaceAsync,getWorkMateStage} from '../src/server/workmate-workspace.js';
import {githubNumber} from '../src/server/github-cli.js';
import {isPathInWorkspace} from '../src/server/workspace-policy.js';

const seed=async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-v4-git-'));const repo=path.join(root,'repo');await fs.mkdir(repo);
 const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git('init','-b','main');git('config','user.name','Workspace Fixture');git('config','user.email','fixture@example.test');
 await fs.writeFile(path.join(repo,'README.md'),'base\n');git('add','.');git('commit','-m','Initial');
 const app=new DuolaWorkApp({dbPath:path.join(root,'db'),autoImportAgentHub:false,worktreesRoot:path.join(root,'trees')});
 app.db.setSetting('duolabase',{enabled:false});
 app.db.upsertMember({id:'m',name:'Fixture',platformId:'codex',location:'local',driverKind:'mock',config:{},status:'ready',statusMessage:'',
 capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:3}});
 return{root,repo,git,app,close:async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});}};
};

test('Conversation worktrees retain their project, skip checkout hooks and run configured scripts asynchronously',async()=>{
 const fixture=await seed();const{app,repo,root}=fixture;
 try {
  const project=ensureWorkspaceProject(app.db,repo);updateProject(app.db,project.id,{scripts:[{id:'prepare',name:'Prepare',command:'printf ready > .prepared',runOnWorktreeCreate:true}]});
  const hook=path.join(root,'post-checkout');await fs.writeFile(hook,'#!'+process.execPath+'\nimport("node:fs").then(fs=>fs.writeFileSync('+JSON.stringify(path.join(root,'unsafe-hook'))+',"1"));\n',{mode:0o700});
  const hooks=path.join(root,'hooks');await fs.mkdir(hooks);await fs.copyFile(hook,path.join(hooks,'post-checkout'));await fs.chmod(path.join(hooks,'post-checkout'),0o700);fixture.git('config','core.hooksPath',hooks);
  const thread=await app.threads.createWorkspaceThread({title:'Isolated',activeOwnerMemberId:'m',projectId:project.id,workspaceStrategy:'worktree',branch:'feature/workbench',startFromOrigin:false});
  assert.equal(thread.projectId,project.id);assert.equal(thread.workspaceStrategy,'worktree');assert.notEqual(thread.workspacePath,repo);
  assert.equal(await fs.readFile(path.join(thread.workspacePath!,'README.md'),'utf8'),'base\n');
  for(let i=0;i<100;i++){try{await fs.access(path.join(thread.workspacePath!,'.prepared'));break;}catch{}await new Promise(r=>setTimeout(r,10));}
  assert.equal(await fs.readFile(path.join(thread.workspacePath!,'.prepared'),'utf8'),'ready');
  await assert.rejects(fs.access(path.join(root,'unsafe-hook')));
  const status=await app.threads.worktreeStatus(thread.id);assert.ok(status.worktrees.some(item=>item.branch==='feature/workbench'));
  const moved=await app.threads.handoffWorktree(thread.id,{branch:'feature/next',startFromOrigin:false});
  assert.notEqual(moved.worktreePath,thread.worktreePath);assert.equal(app.threads.getThread(thread.id)?.projectId,project.id);
  assert.equal(await fs.readFile(path.join(repo,'README.md'),'utf8'),'base\n');
 }finally{await fixture.close();}
});

test('Git stages, unstages, commits with the repository identity and pushes and pulls without a shell',async()=>{
 const fixture=await seed();const{repo,root,git}=fixture;
 try {
  const remote=path.join(root,'origin.git');execFileSync('git',['init','--bare',remote],{stdio:'ignore'});git('remote','add','origin',remote);
  await fs.writeFile(path.join(repo,'README.md'),'changed\n');await gitStage(repo,{paths:['README.md']});
  assert.equal((await gitWorkspaceStatus(repo)).stagedCount,1);await gitStage(repo,{all:true},true);assert.equal((await gitWorkspaceStatus(repo)).stagedCount,0);
  await gitStage(repo,{all:true});const commit=await gitCommit(repo,'UI commit\n\nDetailed body');assert.match(commit.head,/^[a-f0-9]{40}$/);
  assert.equal(git('log','-1','--format=%an'),'Workspace Fixture');await gitPush(repo);await gitPull(repo);
  assert.equal((await gitLog(repo)).commits[0].subject,'UI commit');
  await assert.rejects(gitStage(repo,{paths:['../private']}),/路径|工作区/);
  await fs.symlink(root,path.join(repo,'outside'));
  await assert.rejects(gitStage(repo,{paths:['outside']}),/普通文件/);
  assert.equal(isPathInWorkspace(repo,path.join(repo,'outside','new.txt')),false);
  assert.equal(isPathInWorkspace(repo,'new/sub/file.txt'),true);
 }finally{await fixture.close();}
});

test('Git-based Mate isolation exceeds the old whole-repository file limit and merges only changed files without overwriting concurrent edits',async()=>{
 const fixture=await seed();const{app,repo,root,git}=fixture;
 try {
  const many=path.join(repo,'many');await fs.mkdir(many);for(let n=0;n<4050;n++)await fs.writeFile(path.join(many,n+'.txt'),'base');
  git('add','.');git('commit','-m','Many files');await fs.writeFile(path.join(repo,'README.md'),'uncommitted input\n');
  await fs.writeFile(path.join(repo,'draft.txt'),'existing draft');
  const stage=(await stageWorkMateWorkspaceAsync(app.db,'mate-fixture',repo,'Fixture',undefined,{worktrees:app.worktrees,projectId:'test'}))!;
  assert.ok(stage);assert.equal(await fs.readFile(path.join(stage.cwd,'README.md'),'utf8'),'uncommitted input\n');
  assert.equal(await fs.readFile(path.join(stage.cwd,'draft.txt'),'utf8'),'existing draft');
  await fs.writeFile(path.join(stage.cwd,'README.md'),'agent proposal\n');await fs.writeFile(path.join(stage.cwd,'new.bin'),Buffer.from([1,2,3]));
  await fs.writeFile(path.join(repo,'README.md'),'human edit\n');
  const reopened=getWorkMateStage(app.db,'mate-fixture')!;const published=await reopened.publishAsync();
  assert.ok(published.some(item=>item.conflict));assert.ok(published.some(item=>item.path==='new.bin'));
  assert.equal(await fs.readFile(path.join(repo,'README.md'),'utf8'),'human edit\n');
  assert.equal(await fs.readFile(path.join(repo,'draft.txt'),'utf8'),'existing draft');
  await reopened.clearAsync();await assert.rejects(fs.access(stage.cwd));
  assert.ok((await fs.readdir(repo)).some(file=>file.startsWith('README.conflict-')));
 }finally{await fixture.close();}
});

test('An explicitly selected ignored directory preserves its real files in an isolated workspace',async()=>{
 const fixture=await seed();const{app,repo,git}=fixture;
 try{
  await fs.writeFile(path.join(repo,'.gitignore'),'private-workspaces/\n');git('add','.gitignore');git('commit','-m','Ignore local workspaces');
  const workspace=path.join(repo,'private-workspaces','A');await fs.mkdir(workspace,{recursive:true});
  await fs.writeFile(path.join(workspace,'qa.txt'),'existing local input');
  const stage=(await stageWorkMateWorkspaceAsync(app.db,'ignored-directory',workspace,'Mate',undefined,{worktrees:app.worktrees}))!;
  assert.notEqual(stage.cwd,workspace);assert.equal(await fs.readFile(path.join(stage.cwd,'qa.txt'),'utf8'),'existing local input');
  await fs.writeFile(path.join(stage.cwd,'qa.txt'),'agent edit');await fs.writeFile(path.join(workspace,'qa.txt'),'concurrent original edit');
  const changes=await getWorkMateStage(app.db,'ignored-directory')!.publishAsync();
  assert.ok(changes.some(change=>change.conflict));assert.equal(await fs.readFile(path.join(workspace,'qa.txt'),'utf8'),'concurrent original edit');
  assert.equal(await fs.readFile(path.join(workspace,changes[0].path),'utf8'),'agent edit');
  await stage.clearAsync();
 }finally{await fixture.close();}
});

test('PR writes pin the inspected head, preserve body newlines, and watches wake once for each change',async()=>{
 assert.equal(githubNumber(32650123456),32650123456);
 await assert.rejects(async()=>githubNumber(Number.MAX_SAFE_INTEGER+1));
 const fixture=await seed();await fixture.close();
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-pr-fixture-'));let state='OPEN';let checks='IN_PROGRESS';let head='a'.repeat(40);let reviews=0;let merges=0;let observed='';let bodyFile='';
 const app=new DuolaWorkApp({dbPath:path.join(root,'db'),autoImportAgentHub:false,githubExecutor:async(_cwd,args)=>{
  if(args[0]==='repo')return JSON.stringify({nameWithOwner:'fixture/repo'});
  if(args[0]==='pr'&&args[1]==='view')return JSON.stringify({id:'PR_1',number:1,title:'Fixture',url:'https://github.com/fixture/repo/pull/1',state,headRefOid:head,statusCheckRollup:[{name:'test',status:checks,conclusion:checks==='COMPLETED'?'SUCCESS':null}],comments:[],mergeable:'MERGEABLE'});
  if(args[0]==='api'&&args[1]==='graphql')return JSON.stringify({data:{repository:{pullRequest:{reviewThreads:{nodes:[],pageInfo:{hasNextPage:false}}}}}});
  if(args[0]==='api'&&args[1].endsWith('/reviews')){reviews++;bodyFile=args[args.indexOf('--input')+1];observed=await fs.readFile(bodyFile,'utf8');return'{}';}
  if(args[0]==='pr'&&args[1]==='merge'){merges++;assert.ok(args.includes('--match-head-commit'));state='MERGED';return'';}
  if(args[0]==='run')return'test: passed';
  throw Error('Unexpected GitHub call: '+args.slice(0,3).join(' '));
 }});
 app.db.setSetting('duolabase',{enabled:false});app.db.upsertMember({id:'m',name:'Fixture',platformId:'codex',location:'local',driverKind:'mock',config:{},status:'ready',statusMessage:'',capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
 const thread=app.threads.createThread({title:'PR',activeOwnerMemberId:'m',workspacePath:root});
 try {
  await app.pullRequests.link(thread.id,'fixture/repo',1);
  await assert.rejects(app.pullRequests.review(thread.id,'fixture/repo',1,{body:'Review'}),/expectedHeadSha/);
  await assert.rejects(app.pullRequests.merge(thread.id,'fixture/repo',1,{expectedHeadSha:'b'.repeat(40)}),/新提交/);
  assert.equal(reviews,0);assert.equal(merges,0);
  await app.pullRequests.review(thread.id,'fixture/repo',1,{expectedHeadSha:head,body:'First line\n\nSecond line',event:'COMMENT'});
  assert.equal(JSON.parse(observed).body,'First line\n\nSecond line');await assert.rejects(fs.access(bodyFile));
  await app.pullRequests.watch(thread.id,'fixture/repo',1,'checks');await app.pullRequests.poll();
  assert.equal(app.registry.mockDriver.recordedPrompts.length,0);
  checks='COMPLETED';await app.pullRequests.poll();
  for(let i=0;i<100&&app.registry.mockDriver.recordedPrompts.length<1;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(app.registry.mockDriver.recordedPrompts.length,1);await app.pullRequests.poll();assert.equal(app.registry.mockDriver.recordedPrompts.length,1);
  assert.equal(app.pullRequests.list(thread.id)[0].watchUntil,'off');
  await app.pullRequests.merge(thread.id,'fixture/repo',1,{expectedHeadSha:head,method:'squash'});assert.equal(merges,1);
  const output=await app.pullRequests.ci(thread.id,'fixture/repo',{runId:1,all:true});assert.equal(output.logs,'test: passed');
  await assert.rejects(app.development.tool(thread.id,'ci_rerun',{runId:1},'auto_accept_edits'),/未获批准/);
 }finally{await app.close();await fs.rm(root,{recursive:true,force:true});}
});
