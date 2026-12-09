import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import {chromium} from 'playwright';
import {DuolaWorkApp} from '../src/server/app.js';

test('Inbox dashboard reuses saved accounts, separates feature scope from failures, and remains readable across states, themes and sizes',async()=>{
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dw-inbox-clarity-'));let mode='empty';
 const connectors=[{id:'a',name:'163 · 测试账号',service:'netease-163-mail',status:'active'},{id:'b',name:'Gmail · 常用账号',service:'google-gmail',status:'active'},{id:'c',name:'Gmail · Very long personal account label for readable source details',service:'google-gmail',status:'active'},{id:'f',name:'飞书',service:'feishu',status:'active'}];
 const wrap=(v:unknown)=>({invocationId:'fixture',status:'succeeded',result:{content:[{type:'text',text:JSON.stringify(v)}]}});
 const app=new DuolaWorkApp({dbPath:path.join(temp,'db'),filesDir:path.join(temp,'files'),autoImportAgentHub:false,staticWebDir:path.resolve('dist/web'),externalMcpCaller:async(name,args:any)=>{
  if(name==='connector_list')return {items:connectors};
  if(name==='connector_discover')return args.connectorId==='a'?['list_messages','read_message','mark_message']:args.connectorId==='f'?['feishu_doc_read']:['gmail_list_messages','gmail_get_message'];
  if(name==='connector_call'){
   if(mode==='error'&&args.connectorId==='b')throw Error('HTTP 401 unauthorized');
   const fn=args.toolName,a=args.arguments;
   if(fn==='list_messages')return wrap({messages:mode==='empty'||a.offset>0?[]:[{uid:1,subject:'安全告警：样本',date:'2026-12-09T00:00:00Z'}],total:mode==='empty'?0:1});
   if(fn==='read_message')return wrap({uid:1,subject:'安全告警：样本',body:'异常登录，请核对',seen:false,flagged:false});
   if(fn==='gmail_list_messages')return wrap({messages:mode==='empty'?[]:[{id:'one'}],resultSizeEstimate:mode==='empty'?0:1});
   if(fn==='gmail_get_message')return wrap({id:'one',payload:{headers:[{name:'Subject',value:'Annual subscription renews on January 1'}]},snippet:'Annual plan $19 renews on January 1'});
  }return {};
 }});
 app.db.upsertMember({id:'m',name:'Fixture',platformId:'mock',driverKind:'mock',location:'local',status:'ready',statusMessage:'',config:{},capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
 const instance=app.presets.enableInstance({presetId:'inbox-signal'});await app.presets.scanNow(instance.id);
 const {url}=await app.listen(0,'127.0.0.1');const browser=await chromium.launch({channel:process.env.DUOLAWORK_TEST_BROWSER||'chromium'});
 const shots=process.env.DUOLAWORK_PRESET_SHOTS;if(shots)fs.mkdirSync(shots,{recursive:true});
 try{
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  let releaseLoad!:()=>void;const loadingGate=new Promise<void>(r=>releaseLoad=r);
  await page.route('**/api/v2/presets/*/dashboard',async route=>{await loadingGate;await route.continue();});
  await page.goto(url+'/?thread='+instance.threadId,{waitUntil:'domcontentloaded'});
  await page.getByLabel('正在读取看板').waitFor();releaseLoad();await page.getByTestId('preset-result-empty').waitFor();await page.unrouteAll({behavior:'wait'});
  await page.getByTestId('preset-result-empty').waitFor();assert.equal(await page.getByTestId('preset-gaps').count(),0);assert.equal(await page.getByTestId('preset-mod-actions').count(),0);
  await page.getByTestId('preset-setup-btn').click();await page.getByTestId('preset-setup').locator('input[type="checkbox"]').first().waitFor();
  assert.equal(await page.getByTestId('preset-setup').locator('input[type="checkbox"]:checked').count(),4,'Automatic selection visibly uses all saved active sources');
  await page.getByTestId('preset-setup-btn').click();
  for(const locale of ['zh','en'])for(const theme of ['light','dark'])for(const width of [1440,390,320]){
   await page.evaluate(locale=>localStorage.setItem('dw_locale',locale),locale);await page.reload({waitUntil:'networkidle'});await page.getByTestId('preset-result-empty').waitFor();
   await page.evaluate(theme=>document.documentElement.classList.toggle('dark',theme==='dark'),theme);await page.setViewportSize({width,height:width===1440?900:844});
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   assert.ok(await page.getByTestId('preset-dashboard').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
   if(shots)await page.getByTestId('preset-dashboard').screenshot({path:path.join(shots,`empty-${locale}-${theme}-${width}.png`)});
  }
  await page.setViewportSize({width:1440,height:900});await page.evaluate(()=>localStorage.setItem('dw_locale','zh'));await page.reload({waitUntil:'networkidle'});
  mode='mail';await page.getByTestId('preset-scan-btn').click();await page.getByTestId('preset-card').first().waitFor();assert.equal(await page.getByTestId('preset-gaps').count(),0);
  for(const locale of ['zh','en'])for(const theme of ['light','dark'])for(const width of [1440,390,320]){
   await page.evaluate(locale=>localStorage.setItem('dw_locale',locale),locale);await page.reload({waitUntil:'networkidle'});await page.getByTestId('preset-card').first().waitFor();
   await page.evaluate(theme=>document.documentElement.classList.toggle('dark',theme==='dark'),theme);await page.setViewportSize({width,height:width===1440?900:844});
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   assert.ok(await page.getByTestId('preset-dashboard').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
   if(shots)await page.getByTestId('preset-dashboard').screenshot({path:path.join(shots,`results-${locale}-${theme}-${width}.png`)});
  }
  await page.setViewportSize({width:1440,height:900});await page.evaluate(()=>localStorage.setItem('dw_locale','zh'));await page.reload({waitUntil:'networkidle'});
  await page.getByTestId('preset-source-details').click();await page.getByTestId('preset-source-info').getByText(/无需重复授权/).waitFor();
  if(shots)await page.getByTestId('preset-dashboard').screenshot({path:path.join(shots,'results-sources-zh-1440.png')});
  await page.getByTestId('preset-source-details').click();
  const composer=page.locator('.chat-composer textarea');await composer.fill('保留我的补充要求');await page.getByTestId('preset-quote-card').first().click();assert.equal(await composer.inputValue(),'保留我的补充要求');assert.equal(app.registry.mockDriver.recordedPrompts.length,0);
  mode='error';await page.getByTestId('preset-scan-btn').click();await page.getByTestId('preset-attention').waitFor();assert.equal(await page.getByTestId('preset-gaps').count(),0,'Problems stay behind one attention button');assert.ok(await page.getByTestId('preset-card').count()>0,'One failed source does not hide saved results');
  if(shots)await page.getByTestId('preset-dashboard').screenshot({path:path.join(shots,'partial-error-zh-1440.png')});
  await page.getByTestId('preset-attention').click();await page.getByTestId('preset-gaps').getByText(/已有授权待核验/).waitFor();
  await page.getByTestId('preset-attention').click();assert.equal(await page.getByTestId('preset-gaps').count(),0);
  await page.setViewportSize({width:320,height:844});await page.getByTestId('preset-collapse-btn').click();await page.getByTestId('preset-attention').click();await page.getByTestId('preset-gaps').waitFor();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));await page.getByTestId('preset-attention').click();await page.getByTestId('preset-collapse-btn').click();

  await page.route('**/api/v2/presets/*/dashboard',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({message:'读取暂时不可用，请重试'})}));
  await page.reload({waitUntil:'networkidle'});await page.getByTestId('preset-attention').waitFor();assert.equal(await page.getByTestId('preset-dashboard').getByText('读取暂时不可用，请重试').count(),0);await page.getByTestId('preset-attention').click();await page.getByTestId('preset-dashboard').getByText('读取暂时不可用，请重试').waitFor();
  await page.unroute('**/api/v2/presets/*/dashboard');await page.getByTestId('preset-dashboard').getByRole('button',{name:'重试',exact:true}).click();await page.getByTestId('preset-card').first().waitFor();
 }finally{await browser.close();await app.close();fs.rmSync(temp,{recursive:true,force:true});}
});
