import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';

test('embedded browser bounds stalled scripts, protects private shadow fields, scopes compact snapshots and releases closed tabs', {
  timeout: 65_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-browser-431-'));
  const dbPath = path.join(root, 'db');
  const seed = new DuolaWorkApp({ dbPath, filesDir: path.join(root, 'files'), agentHubDir: root, autoImportAgentHub: false });
  seed.db.setSetting('duolabase', { enabled: false });
  seed.db.upsertMember({ id: 'm', name: 'Browser fixture', platformId: 'fixture', location: 'local', driverKind: 'mock', config: {}, status: 'ready', statusMessage: '',
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 } });
  const thread = seed.threads.createThread({ title: 'Browser recovery', activeOwnerMemberId: 'm', workspacePath: root, permissionMode: 'full_access' });
  await seed.close();
  const fixture = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const url = new URL(req.url!, 'http://fixture');
    if (url.pathname === '/never-finish') { res.writeHead(200, { 'content-type': 'image/png' }); res.write(Buffer.from([137, 80, 78, 71])); return; }
    if (url.pathname === '/slow-resource') return res.end('<title>Interactive page</title><img src="/never-finish"><button onclick="this.textContent=\'Saved\'">Save</button>');
    if (url.pathname === '/shadow') {
      const mode = url.searchParams.get('mode') === 'closed' ? 'closed' : 'open';
      const field = url.searchParams.has('editor') ? '<div contenteditable aria-label="One time code">fixture-only</div>' : '<input type="password" value="fixture-only">';
      return res.end(`<title>Account</title><div id="host" ${url.searchParams.has('hidden') ? 'style="display:none"' : ''}></div><script>
        document.getElementById('host').attachShadow({mode:'${mode}'}).innerHTML=${JSON.stringify(field + '<button>Continue</button>')};
      </script>`);
    }
    if (url.pathname === '/private-frame') return res.end(`<iframe src="http://localhost:${(fixture.address() as any).port}/shadow?mode=closed"></iframe>`);
    if (url.pathname === '/large') return res.end('<title>Product board</title><p>' + '商品说明'.repeat(1500) + '</p>' +
      Array.from({ length: 200 }, (_, i) => `<section id="product-${i}"><button onclick="this.textContent='Selected ${i}'">Product ${i} ${'商品描述'.repeat(30)}</button></section>`).join(''));
    if (url.pathname === '/busy') return res.end('<title>Worker</title><button onclick="setTimeout(()=>{while(true){}},100)">Start job</button>');
    res.end('<title>Normal page</title><button onclick="this.textContent=\'Saved\'">Save</button>');
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (fixture.address() as any).port;
  const { ELECTRON_RUN_AS_NODE: _, NODE_OPTIONS: __, ...env } = process.env;
  const app = await electron.launch({ args: [path.resolve('desktop/main.cjs'), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
    env: { ...env, DUOLAWORK_V2_TEST_MODE: '1', DUOLAWORK_STOP_DAEMON_ON_QUIT: '1', DUOLAWORK_V2_DB: dbPath,
      DUOLAWORK_V2_USER_DATA: path.join(root, 'user-data'), DUOLAWORK_V2_AUTO_IMPORT: '0', DUOLAWORK_V2_PORT: '0', DUOLAWORK_V2_HEADLESS: '1', DUOLAWORK_CLOUD_URL: '' } });
  try {
    const page = await app.firstWindow();
    await page.waitForURL(/127\.0\.0\.1/);
    const origin = new URL(page.url()).origin;
    const call = async (operation: string, args: Record<string, unknown> = {}, ok = true) => {
      const response = await fetch(origin + '/api/v2/threads/' + thread.id + '/preview/control', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'preview_' + operation, arguments: args }), signal: AbortSignal.timeout(16_000) });
      const body = await response.json();
      assert.equal(response.ok, ok, JSON.stringify(body));
      return body;
    };
    const close = (tabId: string) => page.evaluate(async ({ id, tabId }) => (window as any).duolaworkDesktop.previewCommand(id, 'close-tab', { tabId }), { id: thread.id, tabId });

    const slowBegan = Date.now();
    await call('open', { url: base + '/slow-resource', tabId: 'slow-resource' });
    assert.ok(Date.now() - slowBegan < 4000, 'Navigation must finish at DOM readiness while an image keeps loading');
    const interactive = await call('snapshot', { tabId: 'slow-resource' });
    await call('act', { tabId: 'slow-resource', action: 'click', targetId: interactive.targets.find((target: any) => target.name === 'Save').id });
    assert.match((await call('snapshot', { tabId: 'slow-resource' })).snapshot, /Saved/);
    await close('slow-resource');

    // Both open and closed roots, rich editors and cross-origin frames must enforce the same policy.
    for (const [index, pathname] of ['/shadow', '/shadow?mode=closed', '/shadow?editor', '/shadow?mode=closed&editor', '/private-frame'].entries()) {
      const tabId = 'private-' + index;
      await call('open', { url: base + pathname, tabId });
      if (pathname === '/private-frame') {
        const until = Date.now() + 8000;
        let ready = false;
        while (!(ready = await app.evaluate(({ webContents }, url) => webContents.getAllWebContents()
          .some(contents => contents.getURL() === url && !contents.isLoadingMainFrame()), base + pathname)) && Date.now() < until) await delay(20);
        assert.ok(ready, 'The private iframe fixture must finish loading before testing its privacy policy');
      }
      const snapshot = await call('snapshot', { tabId, screenshot: true });
      assert.equal(snapshot.sensitive, true, pathname);
      assert.equal(snapshot.image, undefined);
      assert.deepEqual(snapshot.targets, []);
      assert.equal(snapshot.text, '');
      assert.equal(snapshot.snapshot, '');
      assert.match((await call('evaluate', { tabId, expression: 'document.title' }, false)).message, /私密输入/);
      assert.match((await call('act', { tabId, action: 'scroll', deltaY: 10 }, false)).message, /私密输入/);
      await close(tabId);
    }
    await call('open', { url: base + '/shadow?hidden', tabId: 'hidden' });
    assert.equal((await call('snapshot', { tabId: 'hidden' })).sensitive, false);
    await close('hidden');

    await call('open', { url: base + '/large', tabId: 'large' });
    const large = await call('snapshot', { tabId: 'large' });
    assert.equal(large.snapshotTruncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(large)) <= 20 * 1024, 'Budget covers UTF-8 text, YAML, tree and targets together');
    const scoped = await call('snapshot', { tabId: 'large', selector: '#product-199' });
    const lateTarget = scoped.targets.find((target: any) => target.name.startsWith('Product 199 '));
    assert.ok(lateTarget, 'A truncated page must still allow targeting its later regions');
    await call('act', { tabId: 'large', action: 'click', targetId: lateTarget.id });
    assert.match((await call('snapshot', { tabId: 'large', selector: '#product-199' })).snapshot, /Selected 199/);
    await close('large');

    await call('open', { url: base + '/busy', tabId: 'busy' });
    const ready = await call('snapshot', { tabId: 'busy' });
    await call('act', { tabId: 'busy', action: 'click', targetId: ready.targets.find((target: any) => target.name === 'Start job').id });
    await delay(150);
    const began = Date.now();
    const blocked = call('snapshot', { tabId: 'busy' }, false);
    await delay(100);
    // A different tab must work while the first one is still blocked.
    await call('open', { url: base + '/normal', tabId: 'recovery' });
    assert.ok(Date.now() - began < 6000, 'Opening another tab must not wait for the frozen tab guard');
    assert.match((await blocked).message, /超时/);
    assert.ok(Date.now() - began < 15_000, 'The entire operation must settle, including privacy inspection');
    await call('navigate', { tabId: 'busy', url: base + '/normal' });
    const recovered = await call('snapshot', { tabId: 'busy' });
    await call('act', { tabId: 'busy', action: 'click', targetId: recovered.targets.find((target: any) => target.name === 'Save').id });
    assert.match((await call('snapshot', { tabId: 'busy' })).snapshot, /Saved/);

    // The public evaluate path has the same deadline, including an infinite user expression.
    const evaluationBegan = Date.now();
    assert.match((await call('evaluate', { tabId: 'busy', expression: '(() => { while (true) {} })()' }, false)).message, /超时/);
    assert.ok(Date.now() - evaluationBegan < 15_000);
    await call('navigate', { tabId: 'busy', url: base + '/normal' });
    assert.equal((await call('snapshot', { tabId: 'busy' })).sensitive, false);
    await close('busy');
    await close('recovery');

    const baseline = await app.evaluate(({ webContents }) => webContents.getAllWebContents().length);
    for (let i = 0; i < 20; i++) {
      await call('open', { url: base + '/normal', tabId: 'cycle' });
      await call('snapshot', { tabId: 'cycle', screenshot: i % 2 === 0 });
      await close('cycle');
    }
    await delay(100);
    assert.equal(await app.evaluate(({ webContents }) => webContents.getAllWebContents().length), baseline, 'Closed tabs must release their WebContents');
  } finally {
    const runtime = await fs.readFile(dbPath + '.runtime.json', 'utf8').then(JSON.parse).catch(() => null);
    if (runtime) await fetch('http://127.0.0.1:' + runtime.port + '/api/v2/admin/shutdown', { method: 'POST' }).catch(() => {});
    fixture.closeAllConnections();
    await Promise.allSettled([app.close(), new Promise<void>(resolve => fixture.close(() => resolve()))]);
    await fs.rm(root, { recursive: true, force: true });
  }
});
