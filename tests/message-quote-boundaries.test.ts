import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import {createHash} from 'node:crypto';
import {chromium, type Page} from 'playwright';
import {DuolaWorkApp} from '../src/server/app.js';

test('quote/forward keeps long text and images, finds old targets, and fits reduced mobile viewports without ever sending on selection',async()=>{
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-quote-boundaries-')));
 const app=new DuolaWorkApp({dbPath:path.join(dir,'db'),filesDir:path.join(dir,'files'),autoImportAgentHub:false,staticWebDir:path.resolve('dist/web')});
 app.db.setSetting('duolabase',{enabled:false});
 app.db.upsertMember({id:'m',name:'Quote fixture',platformId:'mock',driverKind:'mock',location:'local',status:'ready',statusMessage:'',config:{},capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:4}});
 const old=app.threads.createThread({title:'完整搜索旧目标',activeOwnerMemberId:'m'});
 app.db.sqlite.prepare('UPDATE v2_threads SET created_at=? WHERE id=?').run('2020-01-01T00:00:00.000Z',old.id);
 const others=Array.from({length:27},(_,i)=>app.threads.createThread({title:'其他会话 '+String(i).padStart(2,'0'),activeOwnerMemberId:'m'}));
 const target=others.at(-1)!;
 const source=app.threads.createThread({title:'完整引用来源',activeOwnerMemberId:'m'});
 const mate=app.workmates.create(source.id,{title:'引用搭档',memberId:'m'}).thread;
 const marker='SOURCE_FINAL_REQUIREMENT_9274';const full='原文开始\n'+'正文'.repeat(7000)+'\n'+marker;
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/iNQAAAAASUVORK5CYII=','base64');
 const image=app.space.saveChatImageBuffer({threadId:source.id,name:'引用图.png',buffer:png,uploaderId:'owner'});
 app.registry.mockDriver.handlers.set('m',async()=>({text:full}));
 const sample=await app.threads.sendUserMessage({threadId:source.id,body:`审计图片\n![引用图](${image.url})`});
 app.registry.mockDriver.handlers.set('m',async()=>({text:'已有引用正文'}));
 await app.threads.sendUserMessage({threadId:target.id,body:'已有会话历史'});
 const turns:any[]=[];app.registry.mockDriver.handlers.set('m',async input=>{turns.push(input);return {text:'新的要求和引用已收到'};});
 const {url}=await app.listen(0,'127.0.0.1');const browser=await chromium.launch({channel:process.env.DUOLAWORK_TEST_BROWSER||'chromium'});
 const page=await browser.newPage({viewport:{width:1440,height:900}});page.setDefaultTimeout(7500);
 const captures=process.env.DUOLAWORK_QUOTE_CAPTURES;if(captures)fs.mkdirSync(captures,{recursive:true});
 const article=(id:string)=>page.locator(`[id="${id}"]`);
 async function open(id:string){await article(id).getByRole('button',{name:'转发',exact:true}).click();const menu=page.getByTestId('forward-menu');await menu.waitFor();return menu;}
 async function sourceThread(){await page.locator('.channel-open-btn').filter({hasText:source.title}).click();await page.getByRole('heading',{name:source.title,exact:true,level:1}).waitFor();}
 try{
  await page.goto(url+'/?thread='+target.id);await page.getByRole('heading',{name:target.title,exact:true,level:1}).waitFor();
  await page.locator('.chat-composer textarea').fill('目标已有草稿');await page.getByTestId('msg-quote-btn').first().click();
  await sourceThread();let menu=await open(sample.agentMessage.id);
  assert.equal(await menu.locator('.fwd-direct').count(),0);
  assert.equal(await menu.getByRole('button',{name:/直接投递/}).count(),0);
  await menu.getByRole('menuitem',{name:target.title,exact:true}).click();
  await page.getByRole('heading',{name:target.title,exact:true,level:1}).waitFor();
  assert.equal(await page.locator('.chat-composer textarea').inputValue(),'目标已有草稿');
  assert.equal(await page.locator('.composer-references .is-message-ref').count(),2);
  assert.equal(turns.length,0);assert.equal(app.threads.listMessages(target.id).length,2);
  await page.locator('.chat-composer textarea').fill('新增要求：完整核对末尾约束');await page.locator('.chat-composer textarea').press('Enter');
  await page.getByText('新的要求和引用已收到',{exact:true}).waitFor();
  const received=app.threads.listMessages(target.id).filter(m=>m.authorKind==='user').at(-1)!;
  assert.ok(received.body.includes(marker));assert.ok(received.body.includes(full.split('\n').map(l=>'> '+l).join('\n')));
  assert.ok(turns.at(-1).prompt.includes(marker));
  await sourceThread();menu=await open(sample.userMessage.id);await menu.getByRole('menuitem',{name:mate.title,exact:true}).click();
  await page.getByRole('heading',{name:mate.title,exact:true,level:1}).waitFor();
  assert.equal(app.threads.listMessages(mate.id).length,0);
  await page.locator('.chat-composer textarea').fill('识别引用图片');await page.locator('.chat-composer textarea').press('Enter');
  await page.getByText('新的要求和引用已收到',{exact:true}).waitFor();
  const attachments=turns.at(-1).images;assert.equal(attachments.length,1);
  assert.equal(createHash('sha256').update(Buffer.from(attachments[0].dataBase64,'base64')).digest('hex'),createHash('sha256').update(png).digest('hex'));
  await sourceThread();menu=await open(sample.agentMessage.id);await menu.getByRole('searchbox').fill(old.title);
  await menu.getByRole('menuitem',{name:old.title,exact:true}).click();
  await page.getByRole('heading',{name:old.title,exact:true,level:1}).waitFor();assert.equal(app.threads.listMessages(old.id).length,0);
  // Return via source-message chip, retaining the staged quote.
  await page.locator('.composer-references .is-message-ref button').first().click();
  await page.getByRole('heading',{name:source.title,exact:true,level:1}).waitFor();
  for(const locale of ['zh','en'])for(const theme of ['light','dark'])for(const [width,height]of [[1440,900],[390,844],[390,480],[320,480]]){
   await page.evaluate(({locale,theme})=>{localStorage.setItem('dw_locale',locale);window.dispatchEvent(new StorageEvent('storage',{key:'dw_locale',newValue:locale}));document.documentElement.classList.toggle('dark',theme==='dark');},{locale,theme});
   await page.setViewportSize({width,height});
   const trigger=article(sample.userMessage.id).getByRole('button',{name:locale==='en'?'Forward':'转发',exact:true});await trigger.click();
   menu=page.getByTestId('forward-menu');await menu.waitFor();await page.waitForTimeout(100);
   const box=(await menu.boundingBox())!;
   assert.ok(box.x>=7&&box.y>=7&&box.x+box.width<=width-7&&box.y+box.height<=height-7,`Menu must fit visual viewport: ${JSON.stringify({width,height,box})}`);
   const hit=await menu.evaluate(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+12));});assert.equal(hit,true,'Portal must not be clipped by the message scroller');
   assert.equal(await menu.getByRole('searchbox').count(),1);
   if(captures)await page.screenshot({path:path.join(captures,`quote-${locale}-${theme}-${width}x${height}.png`)});
   await menu.getByRole('searchbox').fill(old.title);await menu.getByRole('menuitem',{name:old.title,exact:true}).waitFor();
   await page.keyboard.press('Escape');await menu.waitFor({state:'detached'});
  }
  // Reposition while open when the keyboard/viewport reduces height.
  await page.setViewportSize({width:390,height:844});await article(sample.userMessage.id).getByRole('button',{name:'Forward',exact:true}).click();await page.getByTestId('forward-menu').waitFor();
  await page.setViewportSize({width:390,height:420});await page.waitForTimeout(100);
  const resized=(await page.getByTestId('forward-menu').boundingBox())!;assert.ok(resized.y>=7&&resized.y+resized.height<=413);
 }finally{await browser.close();await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
