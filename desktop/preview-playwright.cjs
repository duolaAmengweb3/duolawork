const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { BaseWindow, WebContentsView, session } = require('electron');
const { chromium } = require('playwright-core');
const { default: PQueue } = require('p-queue');
const { createWebContentsTransport } = require('./preview-cdp-transport.cjs');
const {
  sensitive,
  secretToken,
  challenge,
  redact,
  cdp,
  send,
  initialize,
  inspectContext,
  guards: checkPage,
  resetDebugger
} = require('./preview-guard.cjs');

const interactiveRoles = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton',
  'listbox', 'treeitem', 'gridcell', 'menubar', 'tablist', 'textarea'
]);
const MAX_SNAPSHOT_BYTES = 8 * 1024;
const MAX_RESPONSE_BYTES = 18 * 1024;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const utf8Prefix = (value, bytes) => Buffer.from(String(value ?? '')).subarray(0, bytes).toString('utf8').replace(/\uFFFD$/, '');

function snapshotNodes(nodes) {
  const tree = [];
  const targets = [];
  const refs = new Set();
  const visit = values => {
    for (const value of values ?? []) {
      if (!value || typeof value !== 'object') continue;
      if (value.ref) {
        refs.add(value.ref);
        const node = { id: value.ref, role: value.role, name: redact(value.name).trim().slice(0, 80) };
        tree.push(node);
        if (interactiveRoles.has(value.role) || value.cursor === 'pointer') targets.push(node);
      }
      visit(value.children);
    }
  };
  visit(Array.isArray(nodes) ? nodes : [nodes]);
  return { tree, targets, refs };
}

async function resetEngine(entry, detach = false) {
  const pw = entry.pw;
  entry.pw = null;
  entry.dialog = null;
  if (pw) {
    try { pw.transport?.close?.('reset'); } catch {}
    try { await Promise.race([pw.browser?.close?.(), delay(1500)]); } catch {}
  }
  if (detach) resetDebugger(entry);
}

function enqueue(entry, fn) {
  entry.actionQueue ??= new PQueue({ concurrency: 1, timeout: 12_000 });
  entry.lifetime ??= new AbortController();
  return entry.actionQueue.add(async ({ signal }) => {
    entry.operationSignal = signal;
    const stop = () => {
      if (signal.reason?.name !== 'TimeoutError') return;
      entry.unresponsive = true;
      // Playwright cancellation stops its waits. V8 also needs to stop a script that never yields.
      // Disconnect the client first so abandoned operations cannot publish stale results.
      try { entry.pw?.transport?.close?.('operation-timeout'); } catch {}
      const terminate = Promise.allSettled([undefined, ...(entry.childSessions?.keys() ?? [])].map(sessionId =>
        send(entry, 'Runtime.terminateExecution', {}, sessionId)
      ));
      entry.recovering = Promise.race([terminate, delay(1000)]).then(() => resetEngine(entry, true));
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      await entry.recovering;
      // Chromium pauses emulation commands while a JavaScript dialog is open.
      // Dismissing that dialog must not wait for the pending layout command.
      if (!entry.dialog) await entry.layoutReady;
      signal.throwIfAborted();
      const result = await fn(signal);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener('abort', stop);
      if (entry.operationSignal === signal) entry.operationSignal = undefined;
    }
  }, { signal: entry.lifetime.signal }).catch(async error => {
    if (error?.name === 'TimeoutError') {
      await entry.recovering;
      throw new Error('网页操作超时，请重新打开地址或获取快照后继续。');
    }
    throw error;
  });
}

async function ensurePage(entry) {
  if (entry.pw?.page && !entry.pw.page.isClosed() && !entry.pw.transport?.closed) {
    return entry.pw.page;
  }
  await resetEngine(entry);
  const transport = await createWebContentsTransport(entry.view.webContents, {
    getTheme: () => entry.theme || 'system',
    getChildSessions: () => entry.childSessions
  });
  let browser;
  try {
    browser = await chromium.connectOverCDP(transport, { timeout: 8000 });
  } catch (error) {
    try { transport.close('connect-failed'); } catch {}
    throw error;
  }
  const page = browser.contexts()[0]?.pages()[0];
  if (!page) {
    try { transport.close('no-page'); await Promise.race([browser.close(), delay(1000)]); } catch {}
    throw new Error('预览页面尚未就绪');
  }
  page.on('dialog', d => {
    entry.dialog = {
      ...entry.dialog,
      type: d.type(),
      message: redact(d.message()).slice(0, 2000),
      handle: d
    };
  });
  page.on('close', () => {
    if (entry.pw?.page === page) entry.pw = null;
  });
  entry.pw = { transport, browser, page };
  // Keep native actionability checks running in a background view without focusing an OS window.
  await send(entry, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  page.setDefaultTimeout(8000);
  page.setDefaultNavigationTimeout(10_000);
  return page;
}

async function guards(entry, allowSensitive = false) {
  return checkPage(entry, await ensurePage(entry), allowSensitive);
}

async function setTheme(entry, value) {
  if (!['system', 'light', 'dark'].includes(value)) throw new Error('无效的预览主题');
  entry.theme = value;
  if (entry.pw?.page && !entry.pw.page.isClosed()) {
    await entry.pw.page.emulateMedia({ colorScheme: value === 'system' ? null : value });
    return;
  }
  const debug = cdp(entry);
  await debug.sendCommand('Emulation.setEmulatedMedia', {
    features: value === 'system' ? [] : [{ name: 'prefers-color-scheme', value }]
  });
}

function setViewport(entry, spec, scale) {
  return spec ? send(entry, 'Emulation.setDeviceMetricsOverride', {
    width: spec.width, height: spec.height, deviceScaleFactor: 1, mobile: false,
    screenWidth: spec.width, screenHeight: spec.height,
    viewport: { x: 0, y: 0, width: spec.width, height: spec.height, scale }
  }) : send(entry, 'Emulation.clearDeviceMetricsOverride');
}

async function inspectTarget(entry, page, ref) {
  if (typeof ref !== 'string' || !ref.trim() || !entry.snapshotRefs?.has(ref)) {
    throw new Error('网页目标已变化，请重新获取快照');
  }
  const locator = page.getByRef(ref);
  let info;
  try {
    info = await locator.evaluate(function (el) {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        connected: el.isConnected,
        visible: rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none',
        disabled: Boolean(el.disabled),
        type: el.type || '',
        private: [el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute('aria-label')].join(' '),
        label: el.getAttribute('aria-label') || el.innerText || el.placeholder || el.getAttribute('title') || '',
        tag: el.tagName,
        href: el.getAttribute('href'),
        action: el.form?.action ?? el.closest('form')?.action ?? '',
        readOnly: Boolean(el.readOnly || el.getAttribute?.('aria-readonly') === 'true'),
        isContentEditable: Boolean(el.isContentEditable)
      };
    }, undefined, { timeout: 2500, signal: entry.operationSignal });
  } catch {
    throw new Error('网页目标已变化或不可访问，请重新获取快照');
  }
  if (!info?.connected || !info.visible || info.disabled) {
    throw new Error('网页目标不可操作，请重新获取快照');
  }
  if (info.type === 'password' || sensitive.test(info.private)) {
    throw new Error('请手动输入私密内容');
  }
  const label = redact(info.label).slice(0, 200);
  const targetStamp = JSON.stringify([ref, info.label, info.href, info.action, info.type, info.tag]);
  return { locator, info, label, targetStamp };
}

async function snapshot(entry, args) {
  const checks = await guards(entry, true);
  const revision = entry.revision;
  entry.snapshotRefs = new Set();
  if (checks.sensitive) {
    return { title: '', text: '', snapshot: '', tree: [], targets: [], sensitive: true };
  }
  const page = await ensurePage(entry);
  const depth = typeof args.depth === 'number' && Number.isFinite(args.depth) && args.depth >= 1
    ? Math.min(20, Math.floor(args.depth))
    : undefined;
  const subject = typeof args.selector === 'string' && args.selector.trim() ? page.locator(args.selector) : page;
  const options = { mode: 'ai', ...(depth ? { depth } : {}), timeout: 8000, signal: entry.operationSignal };
  const json = await subject.ariaSnapshotJSON(options);
  const rawYaml = await subject.ariaSnapshot(options);
  if (revision !== entry.revision) throw new Error('预览页面已变化，请重新获取快照');
  const redactedYaml = redact(rawYaml);
  const { tree, targets, refs } = snapshotNodes(json);
  const axSensitive = tree.some(node => ['textbox', 'searchbox', 'combobox'].includes(node.role) && sensitive.test(node.name));
  if (axSensitive) {
    return { title: '', text: '', snapshot: '', tree: [], targets: [], sensitive: true };
  }
  entry.snapshotRefs = refs;
  const lines = [];
  let yamlBytes = 0;
  for (const line of redactedYaml.split('\n')) {
    const bytes = Buffer.byteLength(line) + 1;
    if (yamlBytes + bytes > MAX_SNAPSHOT_BYTES) break;
    lines.push(line); yamlBytes += bytes;
  }
  const safeYaml = lines.join('\n');
  const main = await inspectContext(entry, checks.contexts[0], 'snapshot');
  if ((await guards(entry, true)).sensitive) {
    entry.snapshotRefs.clear();
    return { title: '', text: '', snapshot: '', tree: [], targets: [], sensitive: true };
  }
  let screenshotBase64;
  if (args.screenshot) {
    const image = await entry.view.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    if ((await guards(entry, true)).sensitive) {
      entry.snapshotRefs.clear();
      return { title: '', text: '', snapshot: '', tree: [], targets: [], sensitive: true };
    }
    if (revision !== entry.revision) throw new Error('预览页面已变化，请重试');
    if (!image.isEmpty()) screenshotBase64 = image.toPNG().toString('base64');
  }
  const result = {
    title: main.title,
    text: utf8Prefix(main.text, 4000),
    snapshot: safeYaml,
    tree: tree.slice(0, 200),
    targets: targets.slice(0, 200),
    sensitive: false,
    errors: entry.errors.slice(-5).map(error => utf8Prefix(error, 200))
  };
  const truncated = safeYaml !== redactedYaml || result.text !== main.text || tree.length > 200 || targets.length > 200;
  if (truncated || Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE_BYTES) {
    result.snapshotTruncated = true;
    result.snapshotHint = '快照已精简；可传 selector 指定页面区域，或传 depth 缩小范围。控件引用由 Playwright 生成。';
  }
  while (Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE_BYTES && (result.tree.length || result.targets.length)) {
    result.tree.pop(); result.targets.pop();
  }
  return { ...result, screenshotBase64 };
}

async function act(entry, args, inspectOnly = false) {
  await guards(entry);
  const revision = entry.revision;
  const page = await ensurePage(entry);
  if (args.action === 'scroll') {
    const dx = Math.max(-2000, Math.min(2000, Number(args.deltaX) || 0));
    const dy = Math.max(-2000, Math.min(2000, Number(args.deltaY) || 0));
    if (!inspectOnly) {
      await page.evaluate(([x, y]) => window.scrollBy(x, y), [dx, dy]);
    }
    return { ok: true, label: '滚动页面', targetStamp: 'scroll:' + revision };
  }
  const checked = await inspectTarget(entry, page, args.targetId);
  const { locator, info, label, targetStamp } = checked;
  let destination = null;
  if (args.action === 'drag') {
    destination = await inspectTarget(entry, page, args.toTargetId);
  }
  if (inspectOnly) return { label, targetStamp };
  if (args.targetStamp !== targetStamp) throw new Error('网页目标已变化，请重新确认');

  if (args.action === 'click') {
    await locator.click({ timeout: 8000, signal: entry.operationSignal });
  } else if (args.action === 'type') {
    if (typeof args.text !== 'string' || args.text.length > 16_000 || sensitive.test(args.text) || secretToken.test(args.text)) {
      throw new Error('请手动输入私密内容，普通文本最多 16,000 字符');
    }
    if (info.readOnly || (!info.isContentEditable && info.tag !== 'INPUT' && info.tag !== 'TEXTAREA')) {
      throw new Error('此控件不支持普通文本输入');
    }
    try {
      await locator.fill(args.text, { timeout: 8000, signal: entry.operationSignal });
    } catch (error) {
      if (!info.isContentEditable || entry.operationSignal?.aborted) throw error;
      await locator.click({ timeout: 5000 });
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
      await page.keyboard.press('Backspace');
      if (args.text) await page.keyboard.insertText(args.text);
    }
  } else if (args.action === 'select') {
    if (info.tag !== 'SELECT') throw new Error('此控件不是原生下拉框，请直接点击展开选择');
    await locator.selectOption(String(args.value ?? ''), { timeout: 8000, signal: entry.operationSignal });
  } else if (args.action === 'upload') {
    if (!Array.isArray(args.files) || !args.files.length) throw new Error('请选择上传文件');
    await locator.setInputFiles(args.files, { timeout: 8000, signal: entry.operationSignal });
  } else if (args.action === 'press') {
    const key = String(args.key ?? '');
    if (!/^(Enter|Escape|Tab|Backspace|Delete|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|(?:Control|Meta|Alt|Shift)\+\w|[A-Za-z0-9 ])$/.test(key)) {
      throw new Error('不支持的按键');
    }
    await locator.focus({ timeout: 5000 });
    await locator.press(key, { timeout: 8000, signal: entry.operationSignal });
  } else if (args.action === 'hover') {
    await locator.hover({ timeout: 8000, signal: entry.operationSignal });
  } else if (args.action === 'drag') {
    await locator.dragTo(destination.locator, { timeout: 8000, signal: entry.operationSignal });
  } else {
    throw new Error('不支持的预览操作');
  }
  return { ok: true, label, targetStamp };
}

async function evaluate(entry, args) {
  await guards(entry);
  const expression = args.expression;
  if (typeof expression !== 'string' || expression.length > 64_000) {
    throw new Error('求值表达式过长或格式不正确');
  }
  if (challenge.test(expression) ||
      /document\s*\.\s*cookie|localStorage|sessionStorage|indexedDB|credentials|clipboard|password|input[^\n]*value|fetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/i.test(expression)) {
    throw new Error('此表达式涉及私密数据、网络写入或验证，请手动操作');
  }
  const value = await (await ensurePage(entry)).evaluate(expression);
  await guards(entry);
  const raw = JSON.stringify(value ?? null);
  const text = redact(raw);
  const over = Buffer.byteLength(text) > 65536;
  return { text: over ? Buffer.from(text).subarray(0, 65536).toString('utf8') : text, truncated: over };
}

async function waitFor(entry, args) {
  if (![args.text, args.selector, args.url].some(value => typeof value === 'string' && value)) {
    throw new Error('请指定要等待的文本、选择器或地址');
  }
  if (challenge.test([args.text, args.selector, args.url].join(' '))) {
    throw new Error('人机验证须由用户手动完成，不能自动等待或操作');
  }
  await guards(entry);
  const page = await ensurePage(entry);
  const options = { timeout: Math.max(100, Math.min(10_000, Number(args.timeoutMs) || 5000)), signal: entry.operationSignal };
  await Promise.all([
    ...(args.text ? [page.getByText(args.text, { exact: false }).first().waitFor({ ...options, state: 'visible' })] : []),
    ...(args.selector ? [page.locator(args.selector).first().waitFor({ ...options, state: 'attached' })] : []),
    ...(args.url ? [page.waitForURL(url => url.href.includes(args.url), options)] : [])
  ]);
  await guards(entry);
  return { ok: true };
}

async function dialog(entry, args) {
  await initialize(entry);
  if (!entry.dialog) return { ok: true, pending: false };
  if (args.promptText && (sensitive.test(String(args.promptText)) || secretToken.test(String(args.promptText)))) {
    throw new Error('请手动输入私密内容');
  }
  const pending = entry.dialog;
  const promptText = typeof args.promptText === 'string' ? args.promptText.slice(0, 2000) : undefined;
  if (pending.handle) {
    if (args.accept === true) await pending.handle.accept(promptText);
    else await pending.handle.dismiss();
  } else {
    await send(entry, 'Page.handleJavaScriptDialog', {
      accept: args.accept === true,
      ...(promptText !== undefined ? { promptText } : {})
    }, pending.sessionId);
  }
  entry.dialog = null;
  return { ok: true };
}

function isolatedView(width, height) {
  const profile = session.fromPartition('duolawork-render-' + randomUUID());
  profile.setPermissionRequestHandler((_wc, _p, callback) => callback(false));
  profile.setPermissionCheckHandler(() => false);
  profile.webRequest.onBeforeRequest((request, callback) =>
    callback({ cancel: !request.url.startsWith('data:') && !request.url.startsWith('blob:') })
  );
  const window = new BaseWindow({ show: false, width, height });
  const view = new WebContentsView({ webPreferences: { session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  window.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width, height });
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return {
    window,
    view,
    close() {
      if (!window.isDestroyed()) window.contentView.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
      if (!window.isDestroyed()) window.destroy();
    }
  };
}

const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

async function htmlPreview(args) {
  const html = args.html;
  if (typeof html !== 'string' || Buffer.byteLength(html) > 512 * 1024 || /(?:min-|max-)?height\s*:\s*(?:100(?:d|s|l)?vh\b|100%(?!\d))/i.test(html)) {
    throw new Error('HTML 应使用自然高度，最多 512 KiB');
  }
  const width = Math.min(1440, Math.max(240, Number(args.width) || 728));
  const holder = isolatedView(width, 800);
  const messages = [];
  holder.view.webContents.on('console-message', event => {
    if (messages.length < 30) messages.push({ level: event.level, message: redact(event.message).slice(0, 1000) });
  });
  try {
    const dark = args.appearance === 'dark';
    const source = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>*{box-sizing:border-box}html,body{height:auto;margin:0;min-width:0;max-width:100%;overflow-wrap:anywhere}:root{color-scheme:${dark ? 'dark' : 'light'};--background:${dark ? '#10151d' : '#fff'};--foreground:${dark ? '#e1e7ef' : '#253249'};--primary:#456be1;--muted:${dark ? '#202936' : '#eef2f8'};--border:${dark ? '#354051' : '#dce2ed'}}body{font-family:system-ui;background:var(--background);color:var(--foreground)}img,svg,canvas{max-width:100%}</style><body>${html}</body>`;
    await holder.view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(source));
    await holder.view.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const contentHeight = await holder.view.webContents.executeJavaScript('Math.ceil(document.body.getBoundingClientRect().height)');
    if (!Number.isFinite(contentHeight) || contentHeight < 1 || contentHeight > 8192) {
      throw new Error('内容高度超出可预览范围，请使用自然内容高度');
    }
    holder.window.setSize(width, Math.max(40, contentHeight));
    holder.view.setBounds({ x: 0, y: 0, width, height: Math.max(40, contentHeight) });
    await delay(80);
    const image = await holder.view.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    return { contentHeight, width, console: messages, image: { mimeType: 'image/png', base64: image.toPNG().toString('base64') } };
  } finally {
    holder.close();
  }
}

async function recordFrame(entry, params, sessionId) {
  const record = entry.recording;
  if (!record) return;
  await send(entry, 'Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
  if (record.stopping) return;
  record.tail = record.tail.then(async () => {
    if (record.stopping) return;
    try {
      await guards(entry);
      if (record.revision !== entry.revision) throw new Error('页面导航后录制已暂停，请重新开始');
      record.bytes += Buffer.byteLength(params.data, 'base64');
      if (record.bytes > 50 * 1024 * 1024) {
        record.capped = true;
        record.stopping = true;
        await send(entry, 'Page.stopScreencast').catch(() => {});
        return;
      }
      await record.holder.view.webContents.executeJavaScript('dwFrame(' + JSON.stringify(params.data) + ')');
      record.frames++;
    } catch (error) {
      record.error = error.message;
      record.stopping = true;
      await send(entry, 'Page.stopScreencast').catch(() => {});
    }
  }).catch(() => {});
}

async function startRecording(entry, args) {
  await guards(entry);
  if (entry.recording) throw new Error('此标签页正在录制');
  const file = String(args.file ?? '');
  const directory = path.dirname(file);
  const canonical = await fs.realpath(directory);
  if (!path.isAbsolute(canonical) || !/^[\w-]+\.webm$/.test(path.basename(file))) {
    throw new Error('无效的录制输出目录');
  }
  const holder = isolatedView(32, 32);
  await holder.view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<!doctype html><canvas id="screen"></canvas>'));
  await holder.view.webContents.executeJavaScript(`(()=>{const canvas=document.getElementById('screen');canvas.width=1280;canvas.height=800;const chunks=[];let size=0;globalThis.dwRecorder=new MediaRecorder(canvas.captureStream(12),{mimeType:'video/webm;codecs=vp8',videoBitsPerSecond:1800000});globalThis.dwChunks=chunks;dwRecorder.ondataavailable=event=>{size+=event.data.size;if(size<=49*1024*1024)chunks.push(event.data);else if(dwRecorder.state!=='inactive')dwRecorder.stop()};dwRecorder.start(500);globalThis.dwLastFrame=null;globalThis.dwPaintTimer=setInterval(()=>{if(dwLastFrame)canvas.getContext('2d').drawImage(dwLastFrame,0,0)},1000/12);globalThis.dwFrame=data=>new Promise(resolve=>{const image=new Image();image.onload=()=>{canvas.width=image.naturalWidth;canvas.height=image.naturalHeight;canvas.getContext('2d').drawImage(image,0,0);dwLastFrame=image;resolve()};image.onerror=resolve;image.src='data:image/jpeg;base64,'+data})})()`);
  entry.onScreencastFrame = (params, sid) => recordFrame(entry, params, sid);
  entry.recording = { holder, file, bytes: 0, frames: 0, revision: entry.revision, tail: Promise.resolve(), stopping: false };
  await send(entry, 'Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: 1920, maxHeight: 1200, everyNthFrame: 1 });
  return { recording: true, tabId: entry.tabId };
}

async function stopRecording(entry) {
  const record = entry.recording;
  if (!record) throw new Error('此标签页没有正在录制的画面');
  record.stopping = true;
  await send(entry, 'Page.stopScreencast').catch(() => {});
  await record.tail;
  try {
    if (record.error) throw new Error(record.error);
    if (!record.frames) throw new Error('尚未录制到画面，请稍后重试');
    const base64 = await record.holder.view.webContents.executeJavaScript(`new Promise(resolve=>{const done=()=>{clearInterval(dwPaintTimer);dwRecorder.stream.getTracks().forEach(track=>track.stop());dwLastFrame=null;const blob=new Blob(dwChunks,{type:'video/webm'});const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(blob)};if(dwRecorder.state==='inactive')done();else{dwRecorder.onstop=done;dwRecorder.stop()}})`);
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > 50 * 1024 * 1024) throw new Error('录制超过 50 MiB');
    await fs.writeFile(record.file, bytes, { mode: 0o600, flag: 'wx' });
    return { recording: false, frames: record.frames, bytes: bytes.length, capped: Boolean(record.capped) };
  } finally {
    holderClose(record);
    entry.onScreencastFrame = null;
    entry.recording = null;
  }
}

function holderClose(record) {
  try { record.holder?.close?.(); } catch {}
}

function dispose(entry) {
  entry.lifetime?.abort(new Error('预览页面已关闭'));
  if (entry.recording) {
    entry.recording.stopping = true;
    holderClose(entry.recording);
    entry.recording = null;
  }
  entry.onScreencastFrame = null;
  if (!entry.view.webContents.isDestroyed()) {
    if (entry.cdpListener) entry.view.webContents.debugger.off('message', entry.cdpListener);
    if (entry.cdpDetachListener) entry.view.webContents.debugger.off('detach', entry.cdpDetachListener);
  }
  entry.cdpReady = false;
  void resetEngine(entry);
}

async function raceDialog(entry, operation, run) {
  if (entry.dialog) {
    if (operation === 'navigate' || operation === 'evaluate') return { pendingDialog: true };
    throw new Error('网页有待处理的对话框，请先使用 preview_dialog 或手动处理');
  }
  let listener;
  const pending = new Promise((resolve, reject) => {
    listener = (_event, method) => {
      if (method === 'Page.javascriptDialogOpening') {
        if (operation === 'evaluate' || operation === 'navigate') resolve({ pendingDialog: true });
        else reject(new Error('网页有待处理的对话框，请先使用 preview_dialog 或手动处理'));
      }
    };
    cdp(entry).on('message', listener);
  });
  try {
    return await Promise.race([run(), pending]);
  } finally {
    if (!entry.view.webContents.isDestroyed()) {
      cdp(entry).off('message', listener);
    }
  }
}

async function operate(entry, operation, args) {
  await initialize(entry);
  const run = () => {
    if (operation === 'snapshot') return snapshot(entry, args);
    if (operation === 'inspect') return act(entry, args, true);
    if (operation === 'act') return act(entry, args);
    if (operation === 'evaluate') return evaluate(entry, args);
    if (operation === 'wait_for') return waitFor(entry, args);
    if (operation === 'dialog') return dialog(entry, args);
    if (operation === 'recording_start') return startRecording(entry, args);
    if (operation === 'recording_stop') return stopRecording(entry);
    throw new Error('不支持的预览工具');
  };
  return operation === 'dialog' ? run() : raceDialog(entry, operation, run);
}

module.exports = {
  operate,
  htmlPreview,
  dispose,
  redact,
  guards,
  prepare: initialize,
  raceDialog,
  enqueue,
  resetEngine,
  setTheme,
  setViewport
};
