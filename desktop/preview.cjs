const { BaseWindow, WebContentsView, session } = require('electron');
const { inspectPreview } = require('./preview-dom.cjs');

const PARTITION = 'persist:duolawork-preview';

function createPreviewRuntime({ getWindow, getAppUrl, normalizePreviewUrl, previewIsLoopback, shareablePreviewUrl }) {
  const storage = session.fromPartition(PARTITION);
  const entries = new Map();
  let activeThreadId = '';
  let geometry = null;

  function allow(value) {
    const url = normalizePreviewUrl(value);
    if (!url) return false;
    const appUrl = getAppUrl();
    if (!appUrl) return true;
    const [target, trusted] = [new URL(url), new URL(appUrl)];
    if (target.origin === trusted.origin) return false;
    // The local control plane does not require the Electron session cookie.
    return !(previewIsLoopback(url) && previewIsLoopback(appUrl) && target.port === trusted.port);
  }

  storage.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  storage.setPermissionCheckHandler(() => false);
  storage.setDevicePermissionHandler(() => false);
  storage.on('will-download', event => event.preventDefault());
  storage.webRequest.onBeforeRequest((request, callback) => {
    if (request.resourceType === 'mainFrame') return callback({ cancel: !allow(request.url) });
    const target = request.url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
    if (/^(data|blob):/.test(target)) return callback({ cancel: false });
    const entry = [...entries.values()].find(item => item.view.webContents.id === request.webContentsId);
    const top = entry?.view.webContents.getURL() || entry?.pendingUrl || '';
    // A public site must not make requests to local services using the preview network session.
    callback({ cancel: !allow(target) || (previewIsLoopback(target) && !previewIsLoopback(top)) });
  });

  function wc(entry) { return entry.view.webContents; }
  function state(entry) {
    if (!entry || wc(entry).isDestroyed()) return { url: '', loading: false, errorCount: 0, detached: false,
      canGoBack: false, canGoForward: false, revision: 0 };
    return {
      url: shareablePreviewUrl(wc(entry).getURL()) || shareablePreviewUrl(entry.pendingUrl) || '',
      loading: wc(entry).isLoadingMainFrame(), errorCount: entry.errors.length, detached: Boolean(entry.popout),
      canGoBack: wc(entry).navigationHistory.canGoBack(), canGoForward: wc(entry).navigationHistory.canGoForward(),
      revision: entry.revision, error: entry.error || undefined
    };
  }
  function publish(entry) {
    if (entry.id === activeThreadId) layout();
    const window = getWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('dw2:preview-state', { threadId: entry.id, ...state(entry) });
    }
  }

  function place(entry, host, bounds, visible) {
    if (entry.host !== host) {
      if (entry.host && !entry.host.isDestroyed()) entry.host.contentView.removeChildView(entry.view);
      entry.host = host;
      if (host && !host.isDestroyed()) host.contentView.addChildView(entry.view);
    }
    if (host && visible) entry.view.setBounds(bounds);
    entry.view.setVisible(Boolean(host && visible));
    if (!host || !visible) return;
    const width = entry.viewport === 'mobile' ? 390 : 1280;
    const key = [bounds.width, bounds.height, entry.viewport].join(':');
    if (entry.emulation === key) return;
    entry.emulation = key;
    if (entry.viewport === 'fit') wc(entry).disableDeviceEmulation();
    else {
      const scale = Math.min(1, bounds.width / width);
      const height = Math.round(bounds.height / scale);
      wc(entry).enableDeviceEmulation({ screenPosition: 'desktop',
        screenSize: { width, height }, viewSize: { width, height }, deviceScaleFactor: 1, scale });
    }
  }

  function layout() {
    const window = getWindow();
    for (const entry of entries.values()) {
      if (entry.popout && !entry.popout.isDestroyed()) {
        const { width, height } = entry.popout.getContentBounds();
        place(entry, entry.popout, { x: 0, y: 0, width, height }, true);
      } else if (entry.id === activeThreadId && geometry && window && !window.isDestroyed()) {
        const [width, height] = window.getContentSize();
        const { x, y } = geometry;
        const bounds = { x, y, width: Math.min(geometry.width, width - x), height: Math.min(geometry.height, height - y) };
        place(entry, window, bounds, geometry.visible && bounds.width > 0 && bounds.height > 0 &&
          Boolean(wc(entry).getURL() || entry.pendingUrl));
      } else {
        place(entry, null, null, false);
      }
    }
  }

  function destroy(entry) {
    entries.delete(entry.id);
    place(entry, null, null, false);
    if (entry.popout && !entry.popout.isDestroyed()) entry.popout.destroy();
    if (!wc(entry).isDestroyed()) wc(entry).close();
  }

  function entryFor(id) {
    const existing = entries.get(id);
    if (existing) return existing;
    if (entries.size >= 6) {
      const oldest = [...entries.values()].find(entry => !entry.popout && entry.id !== activeThreadId);
      if (!oldest) throw new Error('请关闭一个预览窗口后再打开');
      destroy(oldest);
    }
    const view = new WebContentsView({ webPreferences: {
      session: storage, contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
      navigateOnDragDrop: false, webviewTag: false
    } });
    view.setVisible(false);
    const entry = { id, view, host: null, popout: null, viewport: 'fit', emulation: '', revision: 0,
      errors: [], pendingUrl: '', error: '', theme: 'system' };
    entries.set(id, entry);
    const contents = wc(entry);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-attach-webview', event => event.preventDefault());
    for (const name of ['will-navigate','will-redirect','will-frame-navigate']) {
      contents.on(name, (event, url) => { if (!allow(typeof url === 'string' ? url : event.url)) event.preventDefault(); });
    }
    contents.on('did-start-navigation', details => {
      if (details.isMainFrame) {
        entry.revision++;
        if (!details.isSameDocument) {
          entry.errors = [];
          entry.error = '';
          entry.pendingUrl = details.url;
        }
        publish(entry);
      }
    });
    contents.on('did-stop-loading', () => { entry.pendingUrl = ''; publish(entry); });
    contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        entry.pendingUrl = '';
        entry.error = '无法加载此地址';
        publish(entry);
      }
    });
    contents.on('console-message', event => {
      if (event.level !== 'error') return;
      if (entry.errors.length < 999) entry.errors.push('页面脚本报错');
      publish(entry);
    });
    contents.on('render-process-gone', () => { entry.errors.push('预览页已中断'); entry.error = '请刷新预览页'; publish(entry); });
    return entry;
  }

  async function theme(entry, value) {
    if (!['system','light','dark'].includes(value)) throw new Error('无效的预览主题');
    const debug = wc(entry).debugger;
    if (value === 'system' && !debug.isAttached()) return;
    if (!debug.isAttached()) debug.attach('1.3');
    await debug.sendCommand('Emulation.setEmulatedMedia',
      { features: value === 'system' ? [] : [{ name: 'prefers-color-scheme', value }] });
    entry.theme = value;
  }

  async function navigate(entry, url) {
    if (!allow(url)) throw new Error('此地址无法在预览中打开');
    entry.pendingUrl = normalizePreviewUrl(url);
    entry.error = '';
    entry.revision++;
    publish(entry);
    try { await wc(entry).loadURL(entry.pendingUrl); }
    catch (error) {
      if (error.code !== 'ERR_ABORTED') {
        entry.error = '无法加载此地址';
        entry.pendingUrl = '';
        publish(entry);
        throw new Error(entry.error);
      }
    }
    return state(entry);
  }

  async function command(id, action, args = {}) {
    if (!id || id !== activeThreadId && !entries.get(id)?.popout) throw new Error('请先打开此对话的预览标签');
    const entry = entryFor(id);
    const contents = wc(entry);
    if (action === 'navigate') return navigate(entry, args.url);
    if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    else if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    else if (action === 'reload') contents.reload();
    else if (action === 'stop') contents.stop();
    else if (action === 'viewport' && ['fit','desktop','mobile'].includes(args.value)) { entry.viewport = args.value; layout(); }
    else if (action === 'theme') await theme(entry, args.value);
    else if (action === 'popout') {
      if (!entry.popout) {
        const window = new BaseWindow({ title: 'DuolaWork · 网页预览', width: 1100, height: 760 });
        entry.popout = window;
        window.on('resize', layout);
        window.once('closed', () => {
          entry.popout = null;
          if (!contents.isDestroyed()) { layout(); publish(entry); }
        });
        layout();
      }
      entry.popout.show();
      entry.popout.focus();
    }
    publish(entry);
    return state(entry);
  }

  async function agent(id, operation, args) {
    const entry = entries.get(id);
    if (operation === 'status') return state(entry);
    if (!entry || id !== activeThreadId && !entry.popout) throw new Error('请先打开此对话的预览标签');
    const contents = wc(entry);
    if (operation === 'navigate') {
      if (contents.getURL()) await inspect(entry, { operation: 'inspect', action: 'scroll' });
      return navigate(entry, args.url);
    }
    if (!allow(contents.getURL()) || contents.isLoadingMainFrame()) throw new Error('预览页尚未就绪');
    if (args.revision !== undefined && args.revision !== entry.revision) throw new Error('预览页面已变化，请重新获取快照');
    const revision = entry.revision;
    const text = typeof args.text === 'string' ? args.text : '';
    if (args.action === 'type' && (text.length > 2000 ||
      /(?:\bsk-|\bghp_|\bgithub_pat_|\bAIza|\bBearer\s+|password|credential|secret|access[_ -]?token|密码|验证码|密钥)/i.test(text))) {
      throw new Error('请手动输入私密内容');
    }
    const result = await inspect(entry, { operation, action: args.action, targetId: args.targetId, targetStamp: args.targetStamp,
      text, deltaY: Math.max(-1800, Math.min(1800, Number(args.deltaY) || 0)) });
    if (operation !== 'act' && revision !== entry.revision) throw new Error('预览页面已变化，请重试');
    if (operation === 'snapshot') {
      if (args.screenshot && !result.sensitive && !result.captureBlocked) {
        const image = await contents.capturePage();
        // Inspect again after capture to reject a navigation or a newly displayed private form.
        const after = await inspect(entry, { operation: 'snapshot' });
        if (revision !== entry.revision || after.sensitive || after.captureBlocked) throw new Error('预览页面已变化，请重试');
        result.targets = after.targets;
        if (!image.isEmpty()) result.screenshotBase64 = image.toPNG().toString('base64');
      }
      result.errors = entry.errors.slice(-5);
    }
    return { ...result, url: state(entry).url, revision };
  }

  async function inspect(entry, args) {
    const input = JSON.stringify(args);
    const result = await wc(entry).executeJavaScriptInIsolatedWorld(1005,
      [{ code: '(' + inspectPreview.toString() + ')(' + input + ')' }]);
    if (result?.error) throw new Error(result.error);
    return result;
  }

  return {
    command, agent, state: id => state(entries.get(id)),
    geometry(id, value) {
      if (id && !/^[\w-]{1,160}$/.test(id)) return;
      if (!id || value == null) {
        if (!id || activeThreadId === id) { activeThreadId = ''; geometry = null; layout(); }
        return;
      }
      const fields = ['x','y','width','height'];
      if (fields.some(field => !Number.isFinite(value[field]))) return;
      activeThreadId = id;
      geometry = Object.fromEntries(fields.map(field => [field, Math.max(0, Math.floor(value[field]))]));
      geometry.visible = value.visible === true;
      entryFor(id);
      layout();
    },
    hide(id) { if (id === activeThreadId && geometry) { geometry.visible = false; layout(); } },
    close() { for (const entry of [...entries.values()]) destroy(entry); }
  };
}

module.exports = { createPreviewRuntime, PARTITION };
