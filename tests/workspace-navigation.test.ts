import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { ViewCache } from '../src/web/view-cache.js';

test('A late response cannot undo an invalidation or repopulate a revoked resource', async () => {
  const cache = new ViewCache();
  let finish!: (value: string) => void;
  const slow = () =>
    new Promise<string>((resolve) => {
      finish = resolve;
    });
  const first = cache.read('thread', slow, 1000);
  assert.equal(cache.read('thread', slow, 1000), first);
  await Promise.resolve();
  cache.invalidate('thread');
  cache.put('thread', 'edited');
  finish('previous');
  await first;
  assert.equal(cache.peek('thread'), 'edited');
  cache.invalidate('thread');
  await assert.rejects(
    cache.read(
      'thread',
      async () => {
        throw new Error('offline');
      },
      1000
    )
  );
  assert.equal(cache.peek('thread'), 'edited');
  await assert.rejects(
    cache.read(
      'thread',
      async () => {
        throw Object.assign(new Error(), { status: 403 });
      },
      1000
    )
  );
  assert.equal(cache.peek('thread'), undefined);
});

test('A delayed directory navigation cannot create a folder in the previous directory',async()=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dw-picker-navigation-')));
  const initial=path.join(dir,'initial');fs.mkdirSync(initial);
  const app=new DuolaWorkApp({dbPath:path.join(dir,'db'),filesDir:path.join(dir,'files'),staticWebDir:path.resolve('dist/web'),autoImportAgentHub:false,enableRemoteAccess:false});
  const member=app.db.upsertMember({id:'picker',name:'Picker',platformId:'fixture',driverKind:'mock',location:'local',config:{},
    capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1},status:'ready',statusMessage:''});
  app.db.setSetting('workspace.local.roots',[dir]);
  const thread=app.threads.createThread({title:'Picker fixture',activeOwnerMemberId:member.id,workspacePath:initial});
  const{url}=await app.listen(0,'127.0.0.1');let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;let release=()=>{};
  try{
    browser=await chromium.launch({channel:process.env.DUOLAWORK_TEST_BROWSER||'chromium'});
    const page=await browser.newPage({viewport:{width:390,height:844}});page.setDefaultTimeout(8000);
    await page.goto(url+'/?thread='+thread.id);await page.getByRole('button',{name:'选择工作目录',exact:true}).first().click();
    const dialog=page.getByRole('dialog');await dialog.getByText(initial,{exact:true}).waitFor();
    const gate=new Promise<void>(resolve=>{release=resolve;});
    await page.route('**/workspace-directory?path=*',async route=>{await gate;await route.continue();});
    const pending=page.waitForRequest(request=>request.url().includes('/workspace-directory?path='));
    await dialog.getByRole('button',{name:'根目录',exact:true}).click();await pending;
    const create=dialog.getByRole('button',{name:'新建文件夹',exact:true});assert.equal(await create.isDisabled(),true);
    release();await dialog.getByText(dir,{exact:true}).waitFor();await create.click();
    await dialog.getByRole('textbox',{name:'文件夹名称'}).fill('created-in-new-directory');
    await dialog.getByRole('button',{name:'创建',exact:true}).click();
    const selected=path.join(dir,'created-in-new-directory');await dialog.getByText(selected,{exact:true}).waitFor();
    await dialog.getByRole('button',{name:'使用此目录',exact:true}).click();await dialog.waitFor({state:'hidden'});
    assert.equal(app.threads.getThread(thread.id)?.workspacePath,selected);
    assert.equal(fs.existsSync(path.join(initial,'created-in-new-directory')),false);
  }finally{release();await browser?.close();await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test('Revisits show the right conversation and materials, including while live changes are delayed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-revisit-'));
  const app = new DuolaWorkApp({
    dbPath: path.join(dir, 'db'),
    filesDir: path.join(dir, 'files'),
    staticWebDir: path.resolve('dist/web'),
    autoImportAgentHub: false
  });
  const member = app.db.upsertMember({
    id: 'reader',
    name: 'Reader',
    platformId: 'codex',
    driverKind: 'mock',
    location: 'local',
    config: {},
    capabilities: {
      supportsIsolatedSessions: true,
      supportsSessionResume: true,
      supportsCancel: true,
      maxConcurrentRuns: 1
    },
    status: 'ready',
    statusMessage: ''
  });
  const fixtures = ['甲', '乙'].map((label) => {
    const thread = app.threads.createThread({ title: '项目' + label, activeOwnerMemberId: member.id });
    app.threads.appendSystemMessage({
      threadId: thread.id,
      authorKind: 'agent',
      authorId: member.id,
      body: '对话正文' + label
    });
    const doc = app.space.createDocument({
      threadId: thread.id,
      title: '资料' + label,
      content: '已保存正文' + label
    });
    return { thread, doc };
  });
  const { url } = await app.listen(0, '127.0.0.1');
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  let release = () => {};
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 920 } });
    page.setDefaultTimeout(8000);
    const chat = page.locator('.messages-scroll');
    const recent = page.getByTestId('space-material-list');
    const open = async (label: string) => {
      await page
        .locator('.channel-open-btn')
        .filter({ hasText: '项目' + label })
        .click();
      await chat.getByText('对话正文' + label, { exact: true }).waitFor();
      await recent.getByText('资料' + label, { exact: true }).waitFor();
    };
    await page.goto(url);
    await open('甲');
    await open('乙');
    const resource = '/api/v2/threads/' + fixtures[0].thread.id;
    const reads: string[] = [];
    page.on('request', (request) => {
      const p = new URL(request.url()).pathname;
      if (p === resource || p === resource + '/space') reads.push(p);
    });
    await open('甲');
    assert.deepEqual(reads, []);
    assert.equal(await chat.getByText('对话正文乙').count(), 0);
    await open('乙');
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**' + resource + '/space', async (route) => {
      await delayed;
      await route.continue();
    });
    app.space.createDocument({ threadId: fixtures[0].thread.id, title: '后台新增资料', content: '更新' });
    app.threads.emit({ type: 'thread.space_updated', threadId: fixtures[0].thread.id });
    await open('甲');
    assert.equal(await recent.getByText('资料乙').count(), 0);
    assert.equal(await recent.getByText('后台新增资料').count(), 0);
    release();
    await recent.getByText('后台新增资料').waitFor();
    await recent.getByText('资料甲', { exact: true }).click();
    await page.getByText('已保存正文甲', { exact: true }).waitFor();
    await page.getByRole('button', { name: '返回列表' }).click();
    const docUrl = '/api/v2/artifacts/' + fixtures[0].doc.id;
    const delayedDoc = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**' + docUrl, async (route) => {
      await delayedDoc;
      await route.continue();
    });
    let docReads = 0;
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === docUrl && req.method() === 'GET') docReads++;
    });
    await recent.getByText('资料甲', { exact: true }).click();
    await page.getByText('已保存正文甲', { exact: true }).waitFor();
    assert.equal(docReads, 0);
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    const editor = page.getByRole('textbox', { name: '文稿编辑器' });
    await editor.fill('未保存的手动编辑');
    const response = page.waitForResponse(
      (r) => new URL(r.url()).pathname === docUrl && r.request().method() === 'GET'
    );
    const externalEdit = await page.request.post(url + docUrl, {
      data: { expectedBaseVersion: 1, content: '其他人提交的新版本' }
    });
    assert.ok(externalEdit.ok());
    release();
    await response;
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    assert.equal(await editor.inputValue(), '未保存的手动编辑');
  } finally {
    release();
    await browser.close();
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Home subfolders via Finder keep Parent navigation and mobile picker never overflows or exposes system dialog outside Electron', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-home-root-')));
  const homeSub = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.dw-test-home-picker-')));
  const longRoot = path.join(dir, 'very-long-workspace-root-segment-to-verify-mobile-picker-truncation-without-horizontal-scroll');
  fs.mkdirSync(longRoot, { recursive: true });
  const app = new DuolaWorkApp({
    dbPath: path.join(dir, 'db'),
    filesDir: path.join(dir, 'files'),
    staticWebDir: path.resolve('dist/web'),
    autoImportAgentHub: false,
    enableRemoteAccess: false,
    chooseDirectory: async () => homeSub
  });
  const member = app.db.upsertMember({
    id: 'picker-check',
    name: 'PickerCheck',
    platformId: 'fixture',
    driverKind: 'mock',
    location: 'local',
    config: {},
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 },
    status: 'ready',
    statusMessage: ''
  });
  app.db.setSetting('workspace.local.roots', [longRoot]);
  const thread = app.threads.createThread({ title: 'Mobile Picker Check', activeOwnerMemberId: member.id, workspacePath: longRoot });
  const { url } = await app.listen(0, '127.0.0.1');
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const pickedRes = await fetch(url + '/api/v2/desktop/choose-directory', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.equal(pickedRes.status, 200);
    assert.deepEqual(app.db.getSetting<string[]>('workspace.local.roots', []), [longRoot]);
    const dirRes = await fetch(`${url}/api/v2/threads/${thread.id}/workspace-directory?path=${encodeURIComponent(homeSub)}`);
    assert.equal(dirRes.status, 200);
    const dirJson = await dirRes.json();
    assert.ok(dirJson.parent, 'Subfolder inside home must still allow navigating to Parent');

    browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    await page.goto(url + '/?thread=' + thread.id);
    await page.getByRole('button', { name: '选择工作目录', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText(longRoot, { exact: true }).first().waitFor();
    assert.equal(await dialog.getByRole('button', { name: '用系统窗口选择', exact: true }).count(), 0);
    const rootBtnRect = await dialog.getByRole('button', { name: /项目根目录/ }).boundingBox();
    assert.ok(rootBtnRect && rootBtnRect.x >= 0 && rootBtnRect.x + rootBtnRect.width <= 390, `Root button overflows 390px: ${JSON.stringify(rootBtnRect)}`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false);
  } finally {
    await browser?.close();
    await app.close();
    fs.rmSync(homeSub, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
