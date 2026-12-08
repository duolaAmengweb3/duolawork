import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { DuolaWorkNodeRunner } from '../src/node-runner/index.js';
import { MockDriver } from '../src/server/drivers/mock-driver.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/iNQAAAAASUVORK5CYII=';

async function eventually(fn: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

test('Workspace file endpoint, HTTP Range requests, security guards, and remote VPS fs.read_file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-media-api-'));
  const localWs = path.join(root, 'local-ws');
  const outsideDir = path.join(root, 'outside');
  const remoteWs = path.join(root, 'remote-ws');
  fs.mkdirSync(path.join(localWs, '.artifacts'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(remoteWs, { recursive: true });

  const mdContent = '# 研究结论\n\n这里是本地工作区文档正文。';
  const mdPath = path.join(localWs, '.artifacts', 'research.md');
  fs.writeFileSync(mdPath, mdContent, 'utf8');
  fs.writeFileSync(path.join(localWs, 'space file.md'), '# Space Name', 'utf8');
  const pngBytes = Buffer.from(TINY_PNG_BASE64, 'base64');
  const pngPath = path.join(localWs, 'shot.png');
  fs.writeFileSync(pngPath, pngBytes);
  const mp4Bytes = Buffer.from('0123456789abcdef0123456789abcdef'); // 32 bytes
  const mp4Path = path.join(localWs, 'demo.mp4');
  fs.writeFileSync(mp4Path, mp4Bytes);
  const mp3Bytes = Buffer.from('ID3-test-audio-bytes');
  fs.writeFileSync(path.join(localWs, 'note.mp3'), mp3Bytes);

  const secretPath = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(secretPath, 'top-secret', 'utf8');
  fs.symlinkSync(secretPath, path.join(localWs, 'escape.txt'));

  const remoteFile = path.join(remoteWs, 'remote.mp4');
  const remoteBytes = Buffer.from('hello-remote-video');
  fs.writeFileSync(remoteFile, remoteBytes);
  fs.symlinkSync(secretPath, path.join(remoteWs, 'remote-escape.txt'));

  const app = new DuolaWorkApp({
    dbPath: path.join(root, 'test.sqlite'),
    filesDir: path.join(root, 'files'),
    lockFilePath: path.join(root, 'server.lock'),
    autoImportAgentHub: false
  });
  let runner: DuolaWorkNodeRunner | undefined;
  try {
    app.db.upsertMember({
      id: 'local-media',
      name: 'LocalMedia',
      platformId: 'mock',
      driverKind: 'mock',
      location: 'local',
      config: {},
      status: 'ready',
      statusMessage: '就绪',
      capabilities: { supportsCancel: true, supportsSessionResume: true, supportsIsolatedSessions: true, maxConcurrentRuns: 2 }
    });
    const thread = app.threads.createThread({
      title: 'Workspace File API',
      activeOwnerMemberId: 'local-media',
      workspacePath: localWs
    });

    const { url } = await app.listen(0, '127.0.0.1');

    // 1. Absolute path, relative path, file:// URL, :line, #L..., and %20 encoded paths
    for (const p of [
      mdPath,
      '.artifacts/research.md',
      `file://${encodeURI(mdPath)}`,
      `${mdPath}:42`,
      `${mdPath}#L10-L20`
    ]) {
      const res = await fetch(`${url}/api/v2/threads/${thread.id}/workspace-file?path=${encodeURIComponent(p)}`);
      assert.equal(res.status, 200, `Failed path variant: ${p}`);
      assert.equal(res.headers.get('accept-ranges'), 'bytes');
      assert.match(res.headers.get('content-type') || '', /text\/markdown/);
      assert.equal(await res.text(), mdContent);
    }

    const encodedRes = await fetch(`${url}/api/v2/threads/${thread.id}/workspace-file?path=${encodeURIComponent('space%20file.md')}`);
    assert.equal(encodedRes.status, 200);
    assert.equal(await encodedRes.text(), '# Space Name');

    // 2. HTTP Range (206 & 416) on workspace-file
    const rangeRes = await fetch(`${url}/api/v2/threads/${thread.id}/workspace-file?path=${encodeURIComponent(mp4Path)}`, {
      headers: { Range: 'bytes=0-3' }
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-3/32');
    assert.equal(rangeRes.headers.get('content-length'), '4');
    assert.equal(Buffer.from(await rangeRes.arrayBuffer()).toString(), '0123');

    const badRangeRes = await fetch(`${url}/api/v2/threads/${thread.id}/workspace-file?path=${encodeURIComponent(mp4Path)}`, {
      headers: { Range: 'bytes=999-1000' }
    });
    assert.equal(badRangeRes.status, 416);

    // 3. Traversal & symlink escape must return 403
    for (const bad of ['../outside/secret.txt', secretPath, 'escape.txt']) {
      const res = await fetch(`${url}/api/v2/threads/${thread.id}/workspace-file?path=${encodeURIComponent(bad)}`);
      assert.equal(res.status, 403, `Expected 403 for ${bad}, got ${res.status}`);
    }

    // 4. Import workspace image to Space & Range on /api/v2/space/files/:id
    const wsImgPath = `/api/v2/threads/${thread.id}/workspace-file?path=${encodeURIComponent(pngPath)}`;
    const importRes = await fetch(`${url}/api/v2/threads/${thread.id}/space/import-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ src: wsImgPath, name: 'imported-shot.png' })
    });
    assert.equal(importRes.status, 201);

    const form = new FormData();
    form.append('file', new Blob([mp4Bytes], { type: 'video/mp4' }), 'uploaded.mp4');
    const upRes = await fetch(`${url}/api/v2/threads/${thread.id}/space/files/upload`, { method: 'POST', body: form });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as { file: { id: string } };
    const spaceRangeRes = await fetch(`${url}/api/v2/space/files/${upJson.file.id}`, {
      headers: { Range: 'bytes=4-7' }
    });
    assert.equal(spaceRangeRes.status, 206);
    assert.equal(spaceRangeRes.headers.get('content-range'), 'bytes 4-7/32');
    assert.equal(Buffer.from(await spaceRangeRes.arrayBuffer()).toString(), '4567');

    // 5. Remote VPS fs.read_file RPC
    const pairCode = await (await fetch(`${url}/api/v2/nodes/pair-code`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'VPS node', kind: 'cloud' })
    })).json() as { code: string };
    const paired = await (await fetch(`${url}/api/v2/nodes/pair`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: pairCode.code, name: 'VPS node', kind: 'cloud', platform: process.platform })
    })).json() as { node: { id: string }; nodeToken: string };
    const configPath = path.join(root, 'node.json');
    const members = [{ id: 'remote-media', name: 'RemoteMedia', platformId: 'fixture', localDriverKind: 'mock' as const }];
    fs.writeFileSync(configPath, JSON.stringify({ nodeToken: paired.nodeToken, members }), { mode: 0o600 });
    runner = new DuolaWorkNodeRunner({
      serverUrl: url,
      nodeToken: paired.nodeToken,
      kind: 'cloud',
      name: 'VPS node',
      members,
      allowWorkspaceBrowse: true,
      allowedWorkspaceRoots: [remoteWs],
      configPath,
      outboxPath: path.join(root, 'outbox.json'),
      managedWorkspaceRoot: path.join(root, 'managed'),
      mockDriver: new MockDriver()
    });
    await runner.start();
    await eventually(() => app.nodeHub.isNodeOnline(paired.node.id) && Boolean(app.db.getMember('remote-media')));

    const remoteThread = app.threads.createThread({
      title: 'VPS Workspace File',
      activeOwnerMemberId: 'remote-media',
      workspacePath: remoteWs,
      workspaceNodeId: paired.node.id
    });
    const remoteOk = await fetch(`${url}/api/v2/threads/${remoteThread.id}/workspace-file?path=${encodeURIComponent(remoteFile)}`, {
      headers: { Range: 'bytes=0-4' }
    });
    assert.equal(remoteOk.status, 206);
    assert.equal(remoteOk.headers.get('content-range'), `bytes 0-4/${remoteBytes.length}`);
    assert.equal(Buffer.from(await remoteOk.arrayBuffer()).toString(), 'hello');

    const remoteEscape = await fetch(`${url}/api/v2/threads/${remoteThread.id}/workspace-file?path=${encodeURIComponent('remote-escape.txt')}`);
    assert.equal(remoteEscape.status, 403);
  } finally {
    await runner?.stop();
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Playwright E2E: workspace file chips open Reader as Markdown, inline image/video/audio render, and composer attaches uploaded .mp4', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-media-ui-'));
  const wsDir = path.join(root, 'ws');
  fs.mkdirSync(path.join(wsDir, '.artifacts'), { recursive: true });
  const mdPath = path.join(wsDir, '.artifacts', 'research.md');
  fs.writeFileSync(mdPath, '# 研究结论\n\n这是来自本地工作区的 Markdown 正文。', 'utf8');
  const shotPath = path.join(wsDir, 'shot.png');
  fs.writeFileSync(shotPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
  const videoPath = path.join(wsDir, 'demo.mp4');
  fs.writeFileSync(videoPath, Buffer.from('0123456789abcdef'));
  const audioPath = path.join(wsDir, 'note.mp3');
  fs.writeFileSync(audioPath, Buffer.from('ID3-audio'));
  const uploadMp4 = path.join(root, 'upload-clip.mp4');
  fs.writeFileSync(uploadMp4, Buffer.from('user-uploaded-mp4-bytes'));

  const app = new DuolaWorkApp({
    dbPath: path.join(root, 'ui.sqlite'),
    filesDir: path.join(root, 'files'),
    lockFilePath: path.join(root, 'server.lock'),
    staticWebDir: path.resolve('dist/web'),
    autoImportAgentHub: false
  });
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  let userSentBody = '';
  try {
    app.db.upsertMember({
      id: 'mem_ui_media',
      name: 'Codex',
      platformId: 'codex',
      driverKind: 'mock',
      location: 'local',
      config: {},
      status: 'ready',
      statusMessage: '就绪',
      capabilities: { supportsCancel: true, supportsSessionResume: true, supportsIsolatedSessions: true, maxConcurrentRuns: 2 }
    });
    const thread = app.threads.createThread({
      title: '富媒体与本地链接测试',
      activeOwnerMemberId: 'mem_ui_media',
      workspacePath: wsDir
    });

    app.registry.mockDriver.handlers.set('mem_ui_media', async (input) => {
      userSentBody = input.prompt;
      return {
        text: [
          `[完整研究记录](${mdPath}) 已生成。`,
          '',
          `![截图](${shotPath})`,
          '',
          `[演示视频](${videoPath})`,
          '',
          `[语音说明](${audioPath})`,
          '',
          '[xss](javascript:alert(1))'
        ].join('\n')
      };
    });

    await app.threads.sendUserMessage({ threadId: thread.id, body: '发我研究成果和媒体' });
    const { url } = await app.listen(0, '127.0.0.1');

    const page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    page.setDefaultTimeout(10_000);
    await page.goto(url, { waitUntil: 'networkidle' });

    // 1. Clickable workspace file chip opens Reader as formatted Markdown (not binary!)
    const wsChip = page.locator('[data-workspace-file]', { hasText: '完整研究记录' });
    await wsChip.waitFor();
    const [popup] = await Promise.all([page.waitForEvent('popup'), wsChip.click()]);
    await popup.getByRole('heading', { name: '研究结论' }).waitFor();
    await popup.getByText('这是来自本地工作区的 Markdown 正文。').waitFor();
    await popup.close();

    // 2. Inline workspace image, video, and audio render directly in chat
    const imgLoaded = await page.locator('[data-testid="chat-image-card"] img').first().evaluate(async (img) => {
      if (!(img instanceof HTMLImageElement)) return false;
      if (!img.complete) await new Promise((r) => { img.onload = r; img.onerror = r; });
      return img.naturalWidth > 0;
    });
    assert.equal(imgLoaded, true);

    const videoEl = page.locator('[data-testid="chat-video-card"] video[controls]').first();
    await videoEl.waitFor();
    assert.match((await videoEl.getAttribute('src')) || '', new RegExp(`/api/v2/threads/${thread.id}/workspace-file`));

    const audioEl = page.locator('[data-testid="chat-audio-card"] audio[controls]').first();
    await audioEl.waitFor();
    assert.match((await audioEl.getAttribute('src')) || '', new RegExp(`/api/v2/threads/${thread.id}/workspace-file`));

    // 3. Unsafe javascript: link must NOT render as an anchor
    assert.equal(await page.locator('a[href^="javascript:"]').count(), 0);

    // 4. Composer non-image file upload -> attaches chip -> sends -> renders inline video card in user message
    await page.locator('.chat-composer input[type="file"]:not([accept])').setInputFiles(uploadMp4);
    await page.locator('.composer-references', { hasText: 'upload-clip.mp4' }).waitFor();
    await page.getByRole('button', { name: '发送消息' }).click();

    await eventually(() => /\[upload-clip\.mp4\]\(\/api\/v2\/space\/files\//.test(userSentBody));
    await eventually(async () => (await page.locator('[data-testid="chat-video-card"] video[controls]').count()) >= 2);
    const spaceVideoSrc = await page
      .locator('[data-testid="chat-video-card"] video[controls][src^="/api/v2/space/files/"]')
      .first()
      .getAttribute('src');
    assert.match(spaceVideoSrc || '', /^\/api\/v2\/space\/files\//);
  } finally {
    await browser.close();
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
