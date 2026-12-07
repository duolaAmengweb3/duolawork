import assert from 'node:assert/strict';import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {execFileSync} from 'node:child_process';
import test from 'node:test';import {chromium} from 'playwright';import {DuolaWorkApp} from '../src/server/app.js';
test('Development UI stages, commits, pushes and opens PR details; Plan approval executes once on desktop and fits the phone',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-dev-ui-'));const repo=path.join(root,'repo');await fs.mkdir(repo);
 const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();git('init','-b','main');git('config','user.name','UI fixture');git('config','user.email','fixture@example.test');
 await fs.writeFile(path.join(repo,'README.md'),'base\n');git('add','.');git('commit','-m','Initial');const origin=path.join(root,'origin.git');execFileSync('git',['init','--bare',origin],{stdio:'ignore'});git('remote','add','origin',origin);git('push','-u','origin','main');await fs.writeFile(path.join(repo,'README.md'),'changed\n');
 const app=new DuolaWorkApp({dbPath:path.join(root,'db'),autoImportAgentHub:false,staticWebDir:path.resolve('dist/web'),githubExecutor:async(_cwd,args)=>{
  if(args[0]==='repo')return JSON.stringify({nameWithOwner:'fixture/repo'});
  if(args[0]==='pr'&&args[1]==='list')return JSON.stringify([{number:1,title:'New workspace',state:'OPEN'}]);
  if(args[0]==='pr'&&args[1]==='view')return JSON.stringify({number:1,title:'New workspace',state:'OPEN',url:'https://github.com/fixture/repo/pull/1',headRefOid:'a'.repeat(40),headRefName:'feature/new',baseRefName:'main',body:'A clear review summary',statusCheckRollup:[],comments:[],reviews:[]});
  if(args[0]==='api')return JSON.stringify({data:{repository:{pullRequest:{reviewThreads:{nodes:[],pageInfo:{hasNextPage:false}}}}}});
  return'';
 }});app.db.setSetting('duolabase',{enabled:false});
 app.db.upsertMember({id:'m',name:'Codex',platformId:'codex',location:'local',driverKind:'mock',config:{},status:'ready',statusMessage:'',capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
 const thread=app.threads.createThread({title:'移动端体验改进',activeOwnerMemberId:'m',workspacePath:repo});let executions=0;
 app.registry.mockDriver.handlers.set('m',async input=>{if(input.readOnly){await input.onToolCall!('submit_plan',{summary:'简化会话切换，让工作区和权限始终清晰可见。',steps:[{title:'调整会话导航',details:'保持当前工作区，提供明确的切换入口。'},{title:'验证手机布局',details:'检查 390px 宽度和深浅主题。'}],questions:[]});return{text:'Plan ready'};}executions++;return{text:'已完成方案。'};});
 await app.pullRequests.link(thread.id,'fixture/repo',1);
 const{url}=await app.listen(0,'127.0.0.1');const browser=await chromium.launch({channel:process.env.DUOLAWORK_TEST_BROWSER||'chromium'});
 try{
  const page=await browser.newPage({viewport:{width:1360,height:900}});page.setDefaultTimeout(10000);page.on('pageerror',error=>console.log('PAGE_ERROR',error.message));await page.goto(url);await page.screenshot({path:path.join(root,'initial.png')});await page.getByRole('button',{name:'项目分支',exact:true}).waitFor();
  await page.getByRole('button',{name:'改动',exact:true}).click();await page.getByRole('button',{name:'暂存 README.md',exact:true}).click();
  await page.getByRole('button',{name:'取消暂存 README.md',exact:true}).waitFor();await page.getByRole('textbox',{name:'提交说明',exact:true}).fill('UI verified commit');
  await page.getByRole('button',{name:'提交',exact:true}).click();await page.getByText('工作区没有待处理的改动',{exact:true}).waitFor();await Promise.all([page.waitForResponse(r=>r.url().endsWith('/git/push')&&r.status()===200),page.getByRole('button',{name:'推送',exact:true}).click()]);assert.equal(git('log','origin/main','-1','--format=%s'),'UI verified commit');
  await page.locator('.project-pr-pill').click();await page.getByRole('heading',{name:'#1 New workspace',exact:true}).waitFor();
  const agentSettings=page.getByRole('button',{name:'Agent 设置',exact:true});
  const settings=page.getByRole('dialog',{name:'Agent 设置'});
  const modes=settings.getByRole('region',{name:'执行模式'});
  await agentSettings.click();
  await modes.getByRole('button',{name:'Plan · 先出方案',exact:true}).click();
  await modes.getByRole('button',{name:'Plan · 先出方案',exact:true,pressed:true}).waitFor();
  assert.equal(await modes.getByRole('button',{pressed:true}).count(),1);
  assert.equal(app.threads.getThread(thread.id)?.interactionMode,'plan');
  await settings.getByRole('button',{name:'关闭 Agent 设置'}).click();
  await page.locator('textarea').filter({hasNot:page.locator('[aria-label="PR 评论"]')}).first().fill('请先出方案');await page.getByRole('button',{name:'发送消息',exact:true}).click();
  await page.getByTestId('plan-proposal').waitFor();const capture=process.env.DUOLAWORK_V4_CAPTURES;
  if(capture){await fs.mkdir(capture,{recursive:true});await page.screenshot({path:path.join(capture,'development-desktop-light.png')});}
  await page.getByRole('button',{name:'收起协作空间',exact:true}).click();
  for(const appearance of ['light','dark']){
   await page.setViewportSize({width:390,height:844});await page.evaluate(dark=>document.documentElement.classList.toggle('dark',dark),appearance==='dark');await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
   if(capture)await page.screenshot({path:path.join(capture,'plan-phone-'+appearance+'.png')});
  }
  await page.getByRole('button',{name:'批准方案并开始执行',exact:true}).click();await page.getByText('已完成方案。',{exact:true}).waitFor();assert.equal(executions,1);
  await agentSettings.click();
  await modes.getByRole('button',{name:'全自动',exact:true}).click();
  await modes.getByRole('button',{name:'全自动',exact:true,pressed:true}).waitFor();
  assert.equal(await modes.getByRole('button',{pressed:true}).count(),1);
  assert.equal(app.threads.getThread(thread.id)?.interactionMode,'default');
  assert.equal(app.threads.getThread(thread.id)?.permissionMode,'full_access');
 }finally{await browser.close();await app.close();await fs.rm(root,{recursive:true,force:true});}
});
