import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';

async function eventually<T>(read: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs = 8000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= end) throw new Error('Expected condition timed out');
    await delay(30);
  }
}

test('v4.3 Playwright engine supports AI YAML snapshots, Shadow DOM, OOPIF, OAuth popups, zero-port isolation, hidden anti-deadlock & crash self-healing', {
  timeout: 75_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-pw-v43-'));
  const dbPath = path.join(root, 'db');
  const seed = new DuolaWorkApp({ dbPath, filesDir: path.join(root, 'files'), agentHubDir: root, autoImportAgentHub: false });
  seed.db.setSetting('duolabase', { enabled: false });
  const member = seed.db.upsertMember({
    id: 'm', name: 'PW v43 Fixture', platformId: 'codex', location: 'local', driverKind: 'mock',
    config: {}, status: 'ready', statusMessage: '',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 }
  });
  const thread = seed.threads.createThread({ title: 'PW v43 Acceptance', activeOwnerMemberId: member.id, workspacePath: root, permissionMode: 'full_access' });
  await seed.close();

  const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const srv2 = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/oopif') {
      return res.end('<!doctype html><button id="ob" onclick="this.textContent=\'OOPIF clicked\'">OOPIF save</button>');
    }
    res.end('<!doctype html><title>Site 2</title><body><button>Ok</button></body>');
  });
  await new Promise<void>(r => srv2.listen(0, '127.0.0.1', r));
  const oopifUrl = 'http://localhost:' + (srv2.address() as any).port + '/oopif';

  const srv1 = http.createServer((req, res) => {
    seenHeaders.push(req.headers);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/frame') {
      return res.end('<!doctype html><button onclick="this.textContent=\'Frame clicked\'">Frame save</button>');
    }
    if (req.url === '/opened-tab') {
      return res.end('<!doctype html><title>New Tab Page</title><body><h1>Opened Tab</h1><button>Tab Button</button></body>');
    }
    if (req.url === '/oauth-popup') {
      return res.end(`<!doctype html><title>OAuth</title><body><p>Signing in...</p><script>
        if (window.opener) window.opener.postMessage('oauth-ok', '*');
        setTimeout(() => window.close(), 40);
      </script></body>`);
    }
    if (req.url === '/private') {
      return res.end('<!doctype html><title>Private</title><input type="password" value="secret-123">');
    }
    if (req.url === '/challenge') {
      return res.end('<!doctype html><title>Check</title><div style="position:fixed;top:40px;left:40px"><iframe title="recaptcha challenge" src="/recaptcha/enterprise/bframe" width="400" height="500"></iframe></div>');
    }
    if (req.url?.startsWith('/recaptcha/enterprise/anchor')) {
      return res.end('<!doctype html><title>reCAPTCHA</title><div>badge</div>');
    }
    if (req.url?.startsWith('/recaptcha/enterprise/bframe')) {
      return res.end('<!doctype html><title>recaptcha challenge</title><div>challenge</div>');
    }
    res.end(`<!doctype html><meta charset="utf-8"><title>PW v43</title><body>
      <h1>PW v43 Fixture</h1>
      <button id="cnt" onclick="const n=(Number(this.dataset.n||0)+1);this.dataset.n=String(n);this.textContent='Count '+n">Count 0</button>
      <button id="trusted" onclick="this.dataset.trust=String(event.isTrusted===true);this.textContent='Trusted Done'">New project</button>
      <div id="rich" role="textbox" contenteditable="true" aria-label="Prompt box"></div>
      <div id="bi-log"></div>
      <div id="shadow-host"></div>
      <a id="newtab-link" target="_blank" href="/opened-tab">Open tab</a>
      <button id="oauth-btn" onclick="window.open('/oauth-popup','oauth','width=460,height=600')">OAuth login</button>
      <div id="oauth-result">pending</div>
      <iframe title="LocalFrame" src="/frame"></iframe>
      <iframe title="OOPIF" src="${oopifUrl}"></iframe>
      ${Array.from({ length: 65 }, (_, i) => '<button>Extra ' + i + '</button>').join('')}
      <div class="grecaptcha-badge" style="width:256px;height:60px;position:fixed;bottom:14px;right:14px">
        <iframe title="reCAPTCHA" src="/recaptcha/enterprise/anchor?size=invisible" width="256" height="60"></iframe>
      </div>
      <div style="visibility:hidden;position:absolute;top:-10000px;left:-10000px">
        <iframe title="recaptcha challenge expires in two minutes" src="/recaptcha/enterprise/bframe" width="400" height="580"></iframe>
      </div>
      <footer>This site is protected by reCAPTCHA Enterprise.</footer>
      <script>
        const sh = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
        const sb = document.createElement('button');
        sb.textContent = 'Shadow action';
        sb.onclick = () => { sb.textContent = 'Shadow clicked'; };
        sh.appendChild(sb);
        document.getElementById('rich').addEventListener('beforeinput', e => {
          document.getElementById('bi-log').textContent = e.inputType + ':' + (e.data || '');
        });
        window.addEventListener('message', e => {
          if (e.data === 'oauth-ok') document.getElementById('oauth-result').textContent = 'oauth-ok';
        });
      </script>
    </body>`);
  });
  await new Promise<void>(r => srv1.listen(0, '127.0.0.1', r));
  const url1 = 'http://127.0.0.1:' + (srv1.address() as any).port;

  const { ELECTRON_RUN_AS_NODE: _, NODE_OPTIONS: __, ...env } = process.env;
  const app = await electron.launch({
    args: [path.resolve('desktop/main.cjs'), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: {
      ...env, DUOLAWORK_V2_TEST_MODE: '1', DUOLAWORK_STOP_DAEMON_ON_QUIT: '1',
      DUOLAWORK_V2_DB: dbPath, DUOLAWORK_V2_USER_DATA: path.join(root, 'user-data'),
      DUOLAWORK_V2_AUTO_IMPORT: '0', DUOLAWORK_V2_PORT: '0', DUOLAWORK_V2_HEADLESS: '0', DUOLAWORK_CLOUD_URL: ''
    }
  });
  try {
    const page = await app.firstWindow({ timeout: 50_000 });
    page.setDefaultTimeout(10_000);
    await page.waitForURL(/127\.0\.0\.1/);
    const serverOrigin = new URL(page.url()).origin;
    const call = async (name: string, args: Record<string, unknown> = {}, ok = true) => {
      const response = await fetch(serverOrigin + '/api/v2/threads/' + thread.id + '/preview/control', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: 'preview_' + name, arguments: args }), signal: AbortSignal.timeout(15_000)
      });
      const body = await response.json();
      assert.equal(response.ok, ok, JSON.stringify(body));
      return body;
    };
    const findTarget = (snap: any, name: string) => {
      const item = snap.targets.find((t: any) => t.name === name);
      assert.ok(item, 'Missing target ' + name + ' in ' + snap.snapshot);
      return item.id;
    };

    // 1. Open page and verify AC-1: compact YAML snapshot, Shadow DOM, local iframe, cross-origin OOPIF, trusted click, rich editor
    const fixtureReady = () => eventually(() => app.evaluate(({ webContents }, url) =>
      webContents.getAllWebContents().some(contents => contents.getURL() === url && !contents.isLoadingMainFrame()), url1 + '/'));
    await call('open', { url: url1 });
    await fixtureReady();
    let snap = await call('snapshot');
    assert.equal(typeof snap.snapshot, 'string');
    assert.ok(snap.snapshot.includes('[ref='), 'Snapshot must carry Playwright refs');
    assert.ok(Buffer.byteLength(snap.snapshot) < 15 * 1024, 'Snapshot should stay compact (< 15 KiB)');
    assert.ok(snap.tree.length > 65);

    // Sec-CH-UA header stripped Electron/DuolaWork brands
    const secChUa = seenHeaders.map(h => h['sec-ch-ua']).filter(Boolean).join(' ');
    assert.ok(!/Electron|DuolaWork/i.test(secChUa), 'Unexpected Sec-CH-UA: ' + secChUa);

    // Zero remote-debugging-port on Electron process & mainWindow isolated from Playwright contexts
    assert.ok(!process.argv.some(a => a.includes('--remote-debugging-port')));
    const mainHasNoLeak = await app.evaluate(({ BaseWindow, session }, workbenchUrl) => {
      const argsHaveDebug = process.argv.some(a => a.includes('--remote-debugging-port'));
      let viewHasWorkbench = false;
      for (const w of BaseWindow.getAllWindows()) {
        for (const v of w.contentView.children as any[]) {
          if ('webContents' in v && v.webContents.session !== session.defaultSession) {
            if (v.webContents.getURL().startsWith(workbenchUrl)) viewHasWorkbench = true;
          }
        }
      }
      return !argsHaveDebug && !viewHasWorkbench;
    }, serverOrigin);
    assert.equal(mainHasNoLeak, true);

    await call('act', { action: 'click', targetId: findTarget(snap, 'New project') });
    assert.equal(JSON.parse((await call('evaluate', { expression: 'document.getElementById("trusted").dataset.trust' })).text), 'true');

    await call('act', { action: 'click', targetId: findTarget(snap, 'Shadow action') });
    await call('act', { action: 'click', targetId: findTarget(snap, 'Frame save') });
    await call('act', { action: 'click', targetId: findTarget(snap, 'OOPIF save') });
    await call('act', { action: 'type', targetId: findTarget(snap, 'Prompt box'), text: 'scene 202604' });
    assert.equal(JSON.parse((await call('evaluate', { expression: 'document.getElementById("rich").textContent === "scene 202604"' })).text), true);
    assert.match(JSON.parse((await call('evaluate', { expression: 'document.getElementById("bi-log").textContent' })).text), /insertText/);

    snap = await call('snapshot');
    assert.ok(snap.snapshot.includes('Shadow clicked'));
    assert.ok(snap.snapshot.includes('Frame clicked'));
    assert.ok(snap.snapshot.includes('OOPIF clicked'));

    // 2. AC-2: target="_blank" opens inside built-in tab; about:blank stays blocked; OAuth popup completes postMessage
    const winCountBefore = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
    await call('act', { action: 'click', targetId: findTarget(snap, 'Open tab') });
    const afterNewTab = await eventually(async () => {
      const st = await call('status');
      return (st.tabs?.length === 2 && st.url?.includes('/opened-tab')) ? st : null;
    });
    assert.equal(afterNewTab.tabs.length, 2);
    assert.equal(await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length), winCountBefore);

    // Switch back to default tab and run OAuth popup flow
    const defaultSnap = await call('snapshot', { tabId: 'default' });
    await app.evaluate(({ app }) => {
      const state = globalThis as any;
      state.previewFocusEvents = 0;
      state.previewFocusListener = () => { state.previewFocusEvents++; };
      app.on('browser-window-focus', state.previewFocusListener);
    });
    await call('act', { tabId: 'default', action: 'click', targetId: findTarget(defaultSnap, 'OAuth login') });
    await eventually(async () => {
      const res = await call('evaluate', { tabId: 'default', expression: 'document.getElementById("oauth-result").textContent' });
      return JSON.parse(res.text) === 'oauth-ok';
    });
    await eventually(async () => await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length) === winCountBefore);
    assert.equal(await app.evaluate(({ app }) => {
      const state = globalThis as any;
      app.off('browser-window-focus', state.previewFocusListener);
      return state.previewFocusEvents;
    }), 0, 'Background OAuth must not activate a window when it opens or closes');
    await call('evaluate', { tabId: 'default', expression: 'window.open("about:blank"); true' });
    await delay(80);
    assert.equal(await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length), winCountBefore);

    // 3. AC-3: Hidden/collapsed state 10x alternating screenshot + click (anti-deadlock) & renderer crash self-healing
    const panel = page.locator('#workbench-space');
    await panel.locator('.space-tabs').getByRole('button', { name: '预览', exact: true }).click();
    await panel.getByRole('button', { name: '收起协作空间' }).click();
    for (let i = 0; i < 5; i++) {
      const s = await call('snapshot', { tabId: 'default', screenshot: true });
      assert.ok(s.image?.base64?.startsWith('iVBOR'), 'Missing screenshot in collapsed pass ' + i);
      await call('act', { tabId: 'default', action: 'click', targetId: findTarget(s, 'Count ' + i) });
    }
    const finalCountSnap = await call('snapshot', { tabId: 'default' });
    assert.ok(finalCountSnap.snapshot.includes('Count 5'));

    // Trigger renderer crash and confirm self-healing after reload/navigate
    await app.evaluate(({ BaseWindow, session }) => {
      for (const w of BaseWindow.getAllWindows()) {
        for (const v of w.contentView.children as any[]) {
          if ('webContents' in v && v.webContents.session !== session.defaultSession && v.webContents.getURL().startsWith('http://127.0.0.1:') && !v.webContents.getURL().includes('/opened-tab')) {
            v.webContents.forcefullyCrashRenderer();
            return;
          }
        }
      }
    });
    await delay(100);
    await call('navigate', { tabId: 'default', url: url1 });
    await fixtureReady();
    const recoveredSnap = await call('snapshot', { tabId: 'default' });
    await call('act', { tabId: 'default', action: 'click', targetId: findTarget(recoveredSnap, 'New project') });
    assert.equal(JSON.parse((await call('evaluate', { tabId: 'default', expression: 'document.getElementById("trusted").dataset.trust' })).text), 'true');

    // 4. AC-4: /challenge & /private strictly protected
    await call('navigate', { tabId: 'default', url: url1 + '/challenge' });
    const chalSnap = await call('snapshot', { tabId: 'default' }, false);
    assert.match(chalSnap.message, /人机验证/);

    // Human navigation via address bar can move to /private; agent automation cannot read screenshot or navigate away from private/challenge page.
    await page.getByRole('button', { name: /展开协作空间|打开协作空间/ }).click();
    await panel.locator('.space-tabs').getByRole('button', { name: '预览', exact: true }).click();
    await panel.locator('.preview-tabs > div').first().locator('button').first().click();
    await panel.getByRole('textbox', { name: '预览地址', exact: true }).fill(url1 + '/private');
    await panel.getByRole('button', { name: '打开', exact: true }).click();
    await eventually(async () => (await call('status', { tabId: 'default' })).url?.endsWith('/private'));
    const privSnap = await call('snapshot', { tabId: 'default', screenshot: true });
    assert.equal(privSnap.sensitive, true);
    assert.equal(privSnap.image, undefined);
    const blockedLeave = await call('navigate', { tabId: 'default', url: url1 }, false);
    assert.match(blockedLeave.message, /私密输入/);
  } finally {
    const runtime = await fs.readFile(dbPath + '.runtime.json', 'utf8').then(JSON.parse).catch(() => null);
    if (runtime) await fetch('http://127.0.0.1:' + runtime.port + '/api/v2/admin/shutdown', { method: 'POST' }).catch(() => {});
    srv1.closeAllConnections();
    srv2.closeAllConnections();
    await Promise.allSettled([app.close(), new Promise<void>(r => srv1.close(() => r())), new Promise<void>(r => srv2.close(() => r()))]);
    await fs.rm(root, { recursive: true, force: true });
  }
});
