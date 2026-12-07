import assert from 'node:assert/strict';
import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';import {chromium} from 'playwright';import {DuolaWorkApp} from '../src/server/app.js';
test('Desktop and phone search message history, open read-only archives, launch and stop subtasks and show progress without overflow',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-orchestration-ui-'));const app=new DuolaWorkApp({dbPath:path.join(root,'db'),autoImportAgentHub:false,staticWebDir:path.resolve('dist/web'),worktreesRoot:path.join(root,'trees')});
 app.db.setSetting('duolabase',{enabled:false});app.db.upsertMember({id:'m',name:'UI Agent',platformId:'codex',location:'local',driverKind:'mock',config:{},status:'ready',statusMessage:'',capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:6}});
 const parent=app.threads.createThread({title:'移动应用改造',activeOwnerMemberId:'m',workspacePath:root});
 const other=app.threads.createThread({title:'检索目标会话',activeOwnerMemberId:'m'});let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
 app.registry.mockDriver.handlers.set('m',async input=>{if(app.delegations.list(parent.id).some(task=>input.scopeKey.includes(String(task.childThreadId))))await gate;return {text:'检索与协作均已收到'};});
 await app.threads.sendUserMessage({threadId:other.id,body:'独特的跨会话检索验收标记'});app.threads.updateThread(other.id,{status:'archived'});
 const{url}=await app.listen(0);const browser=await chromium.launch({channel:process.env.DUOLAWORK_TEST_BROWSER||'chromium'});
 try{
  const captures=process.env.DUOLAWORK_V4_CAPTURES;if(captures)await fs.mkdir(captures,{recursive:true});
  for(const [width,height]of [[1360,900],[390,844]]){
   const page=await browser.newPage({viewport:{width,height},isMobile:width<600,hasTouch:width<600});page.setDefaultTimeout(7500);await page.goto(url);if(width<600)await page.getByRole('button',{name:'打开侧边导航'}).click();await page.locator('#workbench-sidebar .channel-open-btn').filter({hasText:parent.title}).click();await page.getByRole('heading',{name:parent.title,exact:true,level:1}).waitFor();
   if(width<600){await page.evaluate(()=>document.documentElement.classList.add('dark'));await page.getByRole('button',{name:'打开侧边导航'}).click();}
   await page.getByRole('textbox',{name:'搜索对话…'}).fill('跨会话检索验收');const results=page.getByRole('region',{name:'历史搜索结果'});await results.getByRole('button',{name:new RegExp(other.title)}).waitFor();
   if(captures)await page.screenshot({path:path.join(captures,'search-'+width+'.png')});
   await results.getByRole('button',{name:new RegExp(other.title)}).click();await page.getByRole('heading',{name:other.title,exact:true}).waitFor();await page.getByText('独特的跨会话检索验收标记',{exact:true}).waitFor();assert.equal(app.threads.getThread(other.id)!.status,'archived');
   if(width<600)await page.getByRole('button',{name:'打开侧边导航'}).click();await page.getByRole('button',{name:new RegExp(parent.title)}).first().click();
   assert.equal(await page.locator('.comm-header').getByRole('button',{name:'子任务',exact:true}).count(),0);
   if(width>=600){
    const collapse=page.getByRole('button',{name:'收起对话栏'});
    assert.equal(await collapse.getAttribute('aria-expanded'),'true');
    await collapse.locator('.lucide-panel-left-close').waitFor();
    await collapse.click();
    const expand=page.getByRole('button',{name:'展开对话栏'});
    await expand.locator('.lucide-panel-left-open').waitFor();
    assert.equal(await expand.getAttribute('aria-expanded'),'false');
    await expand.click();
   }
   await page.getByRole('button',{name:'对话工具',exact:true}).click();
   await page.getByRole('menuitem',{name:'委派给 Agent'}).click();
   const panel=page.getByRole('dialog',{name:'子任务',exact:true});
   const instruction=panel.getByRole('textbox',{name:'要完成什么'});
   await instruction.fill('检查当前改造的交互与回归 '+width);
   await panel.getByRole('checkbox').uncheck();
   await panel.getByRole('button',{name:'开始执行',exact:true}).click();
   await panel.getByRole('progressbar',{name:'子任务进度'}).waitFor();
   if(captures)await page.screenshot({path:path.join(captures,'subtasks-'+width+'.png')});
   assert.equal(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+1),true);
   await panel.getByRole('button',{name:'打开会话',exact:true}).first().click();
   await page.getByRole('button',{name:'返回主会话',exact:true}).click();
   await page.getByRole('heading',{name:parent.title,exact:true,level:1}).waitFor();
   const manage=page.getByRole('button',{name:'管理子任务',exact:true});
   if(!await manage.isVisible())await page.getByRole('button',{name:'展开会话状态看板'}).click();
   await page.getByText('1 项进行中 · '+(width>=600?'0/1':'1/2')+' 项已结束',{exact:true}).waitFor();
   await manage.click();
   const start=performance.now();await panel.getByRole('button',{name:'全部停止',exact:true}).click();
   await page.waitForFunction(()=>![...document.querySelectorAll('.delegation-row-title small')].some(node=>['进行中','正在停止'].includes(node.textContent??'')));assert.ok(performance.now()-start<2000);
   await panel.getByRole('button',{name:'关闭子任务面板'}).click();
   await manage.waitFor({state:'hidden'});
   assert.equal(await page.getByText('子任务 1',{exact:true}).count(),0);
   await page.close();
  }
 }finally{release();await delay(30);await browser.close();await app.close();await fs.rm(root,{recursive:true,force:true});}
});
