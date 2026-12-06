import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron, chromium } from 'playwright';
import type { WebContentsView } from 'electron';
import { DuolaWorkApp } from '../src/server/app.js';

test('Electron isolates and lays out the preview, hides it for overlays, and renders changes at 280 and 410 pixels', {
  timeout: 55_000, skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-phase2-electron-'));
  const workspace = path.join(root,'repo');
  const dbPath = path.join(root,'fixture.sqlite');
  await fs.mkdir(workspace);
  const git = (...args: string[]) => execFileSync('git', args, {cwd:workspace,stdio:'ignore'});
  git('init','-b','main');
  git('config','user.name','Preview Fixture');
  git('config','user.email','fixture@example.test');
  await fs.writeFile(path.join(workspace,'summary.md'),'# Preview fixture\nBefore\n');
  git('add','summary.md');
  git('commit','-m','Initial preview fixture');
  await fs.writeFile(path.join(workspace,'summary.md'),'# Preview fixture\nAfter\n');
  const seed = new DuolaWorkApp({ dbPath, filesDir:path.join(root,'files'), agentHubDir:root, autoImportAgentHub:false });
  seed.db.setSetting('duolabase',{enabled:false});
  const member = seed.db.upsertMember({id:'local-fixture',name:'本地测试成员',status:'ready',statusMessage:'',
    platformId:'codex',location:'local',driverKind:'mock',config:{},
    capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
  seed.threads.createThread({title:'工作台预览验收',activeOwnerMemberId:member.id,workspacePath:workspace});
  await seed.close();

  const fixture = http.createServer((req,res) => {
    res.setHeader('content-type','text/html');
    if (req.url === '/challenge') return res.end('<title>Verification</title><p>Verify you are human</p>');
    if (req.url === '/private') return res.end('<title>Private fixture</title><input type="password" value="fixture-private">');
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>body{margin:0;padding:20px;background:#f1f8ed;color:#17341c;font:16px system-ui}
      h1{font-size:23px;margin:0 0 6px}label,button{display:block;margin-top:12px}
      @media(prefers-color-scheme:dark){body{background:#1b2b24;color:#cce9d5}}</style>
      <title>Preview fixture</title><h1>Preview fixture</h1><p>Independent Electron session</p>
      <label>Project note <input aria-label="Project note"></label>
      <button onclick="this.textContent='Saved'">Save note</button>
      <script>console.error('test preview error')</script>`);
  });
  await new Promise<void>(resolve => fixture.listen(0,'127.0.0.1',resolve));
  const port = (fixture.address() as {port:number}).port;
  const captures = process.env.DUOLAWORK_PHASE2_CAPTURES;
  if (captures) await fs.mkdir(captures,{recursive:true});
  const { ELECTRON_RUN_AS_NODE: _node, NODE_OPTIONS: _nodeOptions, ...baseEnv } = process.env;
  const app = await electron.launch({
    args:[path.resolve('desktop/main.cjs'), ...(process.platform==='linux' ? ['--no-sandbox'] : [])],
    env:{ ...baseEnv, DUOLAWORK_V2_TEST_MODE:'1', DUOLAWORK_V2_USER_DATA:path.join(root,'user-data'),
      DUOLAWORK_V2_DB:dbPath, DUOLAWORK_V2_AUTO_IMPORT:'0', DUOLAWORK_V2_PORT:'0',
      DUOLAWORK_V2_HEADLESS:captures ? '0' : '1', DUOLAWORK_CLOUD_URL:'' }
  }).catch(error => { fixture.close(); throw error; });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(7500);
    await page.evaluate(() => localStorage.setItem('dw2-column-width-space','280'));
    await page.reload();
    const panel = page.locator('#workbench-space');
    const tabs = panel.locator('.space-tabs');
    const preview = tabs.getByRole('button',{name:'预览',exact:true});
    const changes = tabs.getByRole('button',{name:'改动',exact:true});
    await changes.waitFor();
    assert.equal(await tabs.getByRole('button').count(),7);
    await preview.click();
    const address = panel.getByRole('textbox',{name:'预览地址'});
    await address.fill(':' + port);
    await panel.getByRole('button',{name:'打开',exact:true}).click();

    const native = () => app.evaluate(({ BaseWindow, session }) => {
      for (const window of BaseWindow.getAllWindows()) {
        const view = window.contentView.children.find((view): view is WebContentsView =>
          'webContents' in view && (view as WebContentsView).webContents.session !== session.defaultSession);
        if (!view) continue;
        return { visible:view.getVisible(), isolation:view.webContents.session !== session.defaultSession,
          url:view.webContents.getURL(), bounds:view.getBounds(), contentsId:view.webContents.id,
          storage:view.webContents.session.storagePath, windowId:window.id };
      }
      return null;
    });
    const check = async (predicate: () => Promise<boolean>) => {
      const until=Date.now()+6500;
      while (!await predicate()) { if(Date.now()>until) throw Error('Expected native preview state'); await delay(50); }
    };
    await check(async () => Boolean((await native())?.url.endsWith(':'+port+'/')));
    assert.ok((await native())?.storage?.endsWith('duolawork-preview'));
    assert.equal((await native())?.isolation,true);
    await panel.getByText('报错 1',{exact:true}).waitFor();

    const capture = async (name:string) => {
      if (!captures) return;
      await delay(200);
      const filename = path.join(captures,name+'.png');
      // capturePage on the owner window captures the renderer surface. Include the
      // actual child WebContentsView pixels when the native layer is visible.
      const bytes = await app.evaluate(async ({BrowserWindow, nativeImage, session}) => {
        const owner = BrowserWindow.getAllWindows()[0];
        const base = await owner.capturePage();
        const view = owner.contentView.children.find((child): child is WebContentsView =>
          'webContents' in child && (child as WebContentsView).webContents.session !== session.defaultSession);
        if (!view?.getVisible()) return base.toPNG().toString('base64');
        const { width, height } = base.getSize(1);
        const [contentWidth,contentHeight] = owner.getContentSize();
        const bounds = view.getBounds();
        const image = await view.webContents.capturePage();
        const x = Math.round(bounds.x * width / contentWidth), y = Math.round(bounds.y * height / contentHeight);
        const childWidth = Math.min(width-x, Math.round(bounds.width * width / contentWidth));
        const childHeight = Math.min(height-y, Math.round(bounds.height * height / contentHeight));
        const child = image.resize({width:childWidth,height:childHeight}).toBitmap({scaleFactor:1});
        const canvas = base.toBitmap({scaleFactor:1});
        if (image.isEmpty() || child.length !== childWidth*childHeight*4 || canvas.length !== width*height*4) {
          throw new Error('Failed to capture native preview pixels');
        }
        for (let row=0; row<childHeight; row++) {
          child.copy(canvas, ((y+row)*width+x)*4, row*childWidth*4, (row+1)*childWidth*4);
        }
        return nativeImage.createFromBitmap(canvas,{width,height}).toPNG().toString('base64');
      });
      await fs.writeFile(filename,Buffer.from(bytes,'base64'));
    };
    const dimensions = page.getByRole('separator',{name:'协作空间宽度'});
    const resize = async (target:number) => {
      const current = (await panel.boundingBox())!.width;
      if (Math.abs(current-target)<1) return;
      const box = (await dimensions.boundingBox())!;
      const x=box.x+box.width/2,y=box.y+box.height/2;
      await page.mouse.move(x,y);
      await page.mouse.down();
      await page.mouse.move(x+current-target,y);
      await page.mouse.up();
      await page.waitForFunction(width => Math.abs(document.querySelector('#workbench-space')!.getBoundingClientRect().width-width)<2,target);
    };
    for (const dark of [false,true]) {
      if (dark) {
        await page.locator('.comm-theme-toggle').click();
        await page.locator('html.dark').waitFor({state:'attached'});
        await preview.click();
        await panel.getByRole('button',{name:'预览主题'}).click();
        await panel.getByRole('menuitem',{name:'深色',exact:true}).click();
      }
      for (const width of [280,410]) {
        await resize(width);
        await preview.click();
        await check(async () => (await native())?.visible === true);
        assert.ok(await tabs.getByRole('button').evaluateAll(buttons =>
          buttons.every(button=>getComputedStyle(button).whiteSpace==='nowrap'&&button.scrollWidth<=button.clientWidth+1)));
        assert.ok(await panel.locator('.space-content').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await capture(`preview-${width}-${dark?'dark':'light'}`);
        await panel.getByRole('button',{name:'预览尺寸'}).click();
        const menu = panel.getByRole('menu');
        await menu.waitFor();
        await check(async () => (await native())?.visible === false);
        if (width===280) await capture(`preview-menu-${dark?'dark':'light'}`);
        await menu.getByRole('menuitem',{name:'手机 390'}).click();
        await check(async () => (await native())?.visible === true);
        const contentsId = (await native())!.contentsId;
        await check(async () => await app.evaluate(async ({webContents},id) =>
          webContents.fromId(id)!.executeJavaScript('innerWidth'),contentsId) === 390);

        await changes.click();
        await panel.getByRole('button',{name:/summary\.md/}).first().click();
        await panel.getByText('+After',{exact:true}).waitFor();
        assert.equal((await native())?.visible??false,false);
        assert.ok(await panel.locator('.space-content').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await capture(`changes-${width}-${dark?'dark':'light'}`);
      }
    }

    await panel.getByRole('button',{name:'撤销此文件'}).click();
    const confirm = panel.getByRole('alertdialog');
    await confirm.getByText('summary.md',{exact:true}).waitFor();
    await confirm.getByRole('button',{name:'取消',exact:true}).click();
    assert.match(await fs.readFile(path.join(workspace,'summary.md'),'utf8'), /After/);
    await panel.getByRole('button',{name:'撤销此文件'}).click();
    await confirm.getByRole('button',{name:'确认恢复',exact:true}).click();
    await panel.getByText('工作区没有待处理的改动',{exact:true}).waitFor();
    assert.match(await fs.readFile(path.join(workspace,'summary.md'),'utf8'), /Before/);

    await preview.click();
    await check(async () => (await native())?.visible === true);
    const current = (await native())!;
    const { inspectPreview } = createRequire(import.meta.url)('../desktop/preview-dom.cjs');
    const toolDOM = (command: object) => app.evaluate(({webContents},{id,code}) =>
      webContents.fromId(id)!.executeJavaScriptInIsolatedWorld(1005,[{code}]),
    {id:current.contentsId, code:'(' + inspectPreview.toString() + ')(' + JSON.stringify(command) + ')'});
    const initial = await toolDOM({operation:'snapshot'});
    const targetId = initial.targets.find((target: {label:string})=>target.label==='Save note').id;
    const checked = await toolDOM({operation:'inspect',action:'click',targetId});
    assert.ok((await toolDOM({operation:'act',action:'click',targetId,targetStamp:'stale'})).error);
    assert.ok((await toolDOM({operation:'act',action:'click',targetId,targetStamp:checked.targetStamp})).ok);
    assert.match((await toolDOM({operation:'snapshot'})).text,/Saved/);
    const unsafe = await page.evaluate(async () => {
      const bridge = (window as any).duolaworkDesktop;
      const id = document.querySelector('.channel-open-btn.selected')?.getAttribute('data-thread-id');
      const state = await fetch('/api/v2/bootstrap').then(response=>response.json());
      const threadId = id || state.threads[0].id;
      return Promise.all(['file:///etc/hosts',location.origin + '/api/v2/bootstrap','javascript:alert(1)'].map(url =>
        bridge.previewCommand(threadId,'navigate',{url})));
    });
    assert.ok(unsafe.every((result:any)=>Boolean(result.error)));
    const windowsBeforePopup=await app.evaluate(({BaseWindow})=>BaseWindow.getAllWindows().length);
    await app.evaluate(async ({webContents},id) => webContents.fromId(id)!.executeJavaScript('window.open("about:blank");null'),current.contentsId);
    assert.equal(await app.evaluate(({BaseWindow})=>BaseWindow.getAllWindows().length),windowsBeforePopup);

    await panel.getByRole('button',{name:'预览主题'}).click();
    await panel.getByRole('menuitem',{name:'深色',exact:true}).click();
    await check(async () => app.evaluate(async ({webContents},id) =>
      webContents.fromId(id)!.executeJavaScript('matchMedia("(prefers-color-scheme: dark)").matches'),current.contentsId));
    for (const [pathname, expect] of [['/challenge','人机验证'],['/private','私密输入']]) {
      await address.fill(':' + port + pathname);
      await panel.getByRole('button',{name:'打开',exact:true}).click();
      await check(async () => (await native())?.url.endsWith(pathname) === true);
      const result = await toolDOM({operation:'inspect',action:'scroll'});
      assert.match(result.error,new RegExp(expect));
      if (pathname === '/private') {
        const snapshot = await toolDOM({operation:'snapshot'});
        assert.equal(snapshot.sensitive,true);
        assert.deepEqual(snapshot.targets,[]);
        assert.equal(snapshot.text,'');
      }
    }
    await panel.getByRole('button',{name:'弹出预览窗口'}).click();
    await check(async () => (await native())?.windowId !== current.windowId);
    const popoutId = (await native())?.windowId;
    await app.evaluate(({BaseWindow},id)=>BaseWindow.getAllWindows().find(w=>w.id===id)?.close(),popoutId);
    await check(async () => (await native())?.windowId===current.windowId);
    await panel.getByRole('button',{name:'收起协作空间'}).click();
    await check(async () => ((await native())?.visible ?? false) === false);

    const browser = await chromium.launch({channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium'});
    try {
      const plain = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
      plain.setDefaultTimeout(7500);
      await plain.goto(page.url());
      const all = plain.locator('#workbench-space');
      if (!(await all.isVisible())) await plain.getByRole('button',{name:/展开协作空间|打开协作空间/}).click();
      await all.getByRole('button',{name:'预览',exact:true}).click();
      await all.getByRole('link',{name:/在新标签页打开/}).waitFor();
      assert.equal(await all.getByTestId('preview-anchor').count(),0);
    } finally { await browser.close(); }
  } finally {
    await app.close();
    fixture.close();
    await fs.rm(root,{recursive:true,force:true});
  }
});
