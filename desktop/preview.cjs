const { BaseWindow, WebContentsView, session, app } = require('electron');
const { randomUUID, createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Engine = require('./preview-playwright.cjs');

const PARTITION = 'persist:duolawork-preview';
const OAUTH_POPUP_RE = /accounts\.google\.com|oauth|auth0|login\.microsoftonline\.com|github\.com\/login\/oauth|appleid\.apple\.com|\/oauth-popup\b/i;
const presets = {
  desktop: [1280, 800],
  mobile: [390, 844],
  tablet: [768, 1024],
  'iphone-se': [375, 667],
  'iphone-16': [402, 874],
  'pixel-9': [412, 915],
  'ipad-pro': [1024, 1366]
};

function readPreviewProxyUrl() {
  const override = typeof process.env.DUOLAWORK_PREVIEW_PROXY_URL === 'string'
    ? process.env.DUOLAWORK_PREVIEW_PROXY_URL.trim()
    : '';
  if (override) return override.replace(/\/+$/, '');
  if (process.env.DUOLAWORK_V2_TEST_MODE === '1') return '';
  try {
    const raw = fs.readFileSync(path.join(os.homedir(), '.config', 'agent-hub', 'config.json'), 'utf8');
    const cfg = JSON.parse(raw);
    const proxy = typeof cfg?.browserProxyUrl === 'string' ? cfg.browserProxyUrl.trim() : '';
    return proxy.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function createPreviewRuntime({ getWindow, getAppUrl, normalizePreviewUrl, previewIsLoopback, shareablePreviewUrl }) {
  const entries = new Map();
  const activeTabs = new Map();
  const profiles = new Set(['default']);
  const storages = new Map();
  const storageReady = new Map();
  const appliedProxies = new Map();
  let activeThreadId = '';
  let geometry = null;
  let hiddenHost;

  const profilesFile = path.join(app.getPath('userData'), 'preview-profiles.json');
  try {
    for (const name of JSON.parse(fs.readFileSync(profilesFile, 'utf8'))) {
      if (typeof name === 'string' && name.length <= 64 && !/[\0\r\n]/.test(name)) profiles.add(name);
    }
  } catch {}

  function allow(value) {
    const url = normalizePreviewUrl(value);
    if (!url) return false;
    const appUrl = getAppUrl();
    if (!appUrl) return true;
    const [target, trusted] = [new URL(url), new URL(appUrl)];
    return target.origin !== trusted.origin &&
      !(previewIsLoopback(url) && previewIsLoopback(appUrl) && target.port === trusted.port);
  }

  function applySessionProxy(storage, proxyUrl) {
    if (proxyUrl) {
      return storage.setProxy({ proxyRules: proxyUrl, proxyBypassRules: 'localhost,127.0.0.1,::1,<local>' }).catch(() => {});
    }
    return Promise.resolve();
  }

  async function ensureProxy(profileId) {
    await (storageReady.get(profileId) || Promise.resolve());
    const storage = storages.get(profileId);
    if (!storage) return;
    const nextProxy = readPreviewProxyUrl();
    if (nextProxy === appliedProxies.get(profileId)) return;
    appliedProxies.set(profileId, nextProxy);
    const pending = nextProxy
      ? storage.setProxy({ proxyRules: nextProxy, proxyBypassRules: 'localhost,127.0.0.1,::1,<local>' }).catch(() => {})
      : storage.setProxy({ mode: 'direct' }).catch(() => {});
    storageReady.set(profileId, pending);
    await pending;
  }

  function storageFor(profileId) {
    if (typeof profileId !== 'string' || !profileId.trim() || profileId.length > 64 || /[\0\r\n]/.test(profileId)) {
      throw new Error('登录配置名称无效');
    }
    if (storages.has(profileId)) return storages.get(profileId);
    profiles.add(profileId);
    try {
      fs.mkdirSync(path.dirname(profilesFile), { recursive: true });
      fs.writeFileSync(profilesFile, JSON.stringify([...profiles]), { mode: 0o600 });
    } catch {}
    const safe = profileId.replace(/[^\w-]/g, '-').slice(0, 32) + '-' +
      createHash('sha256').update(profileId).digest('hex').slice(0, 12);
    const storage = session.fromPartition(profileId === 'default' ? PARTITION : PARTITION + '-' + safe);
    storages.set(profileId, storage);

    const cleanUa = storage.getUserAgent().replace(/\s+(?:Electron|DuolaWork)\/[^\s]+/g, '');
    if (cleanUa) storage.setUserAgent(cleanUa);

    const proxyUrl = readPreviewProxyUrl();
    appliedProxies.set(profileId, proxyUrl);
    storageReady.set(profileId, applySessionProxy(storage, proxyUrl));

    storage.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    storage.setPermissionCheckHandler(() => false);
    storage.setDevicePermissionHandler(() => false);
    storage.on('will-download', (event, item) => {
      if (process.env.DUOLAWORK_V2_TEST_MODE === '1') {
        event.preventDefault();
        return;
      }
      try {
        const dir = app.getPath('downloads');
        fs.mkdirSync(dir, { recursive: true });
        const raw = path.basename(item.getFilename() || 'download').replace(/[\\/:*?"<>|\0\r\n]+/g, '_').trim() || 'download';
        const parsed = path.parse(raw);
        let dest = path.join(dir, raw);
        let idx = 1;
        while (fs.existsSync(dest) && idx < 1000) {
          dest = path.join(dir, `${parsed.name} (${idx++})${parsed.ext}`);
        }
        item.setSavePath(dest);
        item.once('done', (_e, downloadState) => {
          if (downloadState !== 'completed') return;
          const active = [...entries.values()].find(i => i.profileId === profileId && isActive(i)) ||
            [...entries.values()].find(i => i.profileId === profileId);
          if (active) {
            active.lastDownload = path.basename(dest);
            publish(active);
          }
        });
      } catch {
        event.preventDefault();
      }
    });

    storage.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = details.requestHeaders;
      if (headers) {
        for (const key of Object.keys(headers)) {
          const lower = key.toLowerCase();
          if ((lower === 'sec-ch-ua' || lower === 'sec-ch-ua-full-version-list') && typeof headers[key] === 'string') {
            headers[key] = headers[key].replace(/"(?:Electron|DuolaWork)"/gi, '"Google Chrome"');
          }
        }
      }
      callback({ requestHeaders: headers });
    });

    storage.webRequest.onBeforeRequest((request, callback) => {
      if (request.resourceType === 'mainFrame') return callback({ cancel: !allow(request.url) });
      const target = request.url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
      if (/^(data|blob):/.test(target)) return callback({ cancel: false });
      const entry = [...entries.values()].find(item => item.view.webContents.id === request.webContentsId);
      const top = entry?.view.webContents.getURL() || entry?.pendingUrl || '';
      callback({ cancel: !allow(target) || (previewIsLoopback(target) && !previewIsLoopback(top)) });
    });

    return storage;
  }

  const wc = entry => entry.view.webContents;
  const current = id => entries.get(id + ':' + (activeTabs.get(id) || 'default'));
  const isActive = entry => entry.threadId === activeThreadId && entry.tabId === (activeTabs.get(entry.threadId) || 'default');

  function state(entry, threadId = entry?.threadId) {
    const tabs = [...entries.values()].filter(item => item.threadId === threadId).map(item => ({
      id: item.tabId,
      profileId: item.profileId,
      title: Engine.redact(wc(item).getTitle()).slice(0, 150) || 'New tab',
      url: shareablePreviewUrl(wc(item).getURL()) || ''
    }));
    const base = { tabs, activeTabId: activeTabs.get(threadId) || 'default', profiles: [...profiles] };
    if (!entry || wc(entry).isDestroyed()) {
      return { ...base, url: '', loading: false, errorCount: 0, detached: false, canGoBack: false, canGoForward: false, revision: 0 };
    }
    return {
      ...base,
      tabId: entry.tabId,
      profileId: entry.profileId,
      url: shareablePreviewUrl(wc(entry).getURL()) || shareablePreviewUrl(entry.pendingUrl) || '',
      loading: wc(entry).isLoadingMainFrame() && !entry.domReady,
      errorCount: entry.errors.length,
      detached: Boolean(entry.popout),
      canGoBack: wc(entry).navigationHistory.canGoBack(),
      canGoForward: wc(entry).navigationHistory.canGoForward(),
      revision: entry.revision,
      error: entry.error || undefined,
      recording: Boolean(entry.recording),
      lastDownload: entry.lastDownload || undefined,
      dialog: entry.dialog ? { type: entry.dialog.type, message: entry.dialog.message } : undefined,
      viewport: entry.viewport,
      viewportSpec: entry.viewportSpec
    };
  }

  function publish(entry) {
    if (isActive(entry)) layout();
    const window = getWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('dw2:preview-state', { threadId: entry.threadId, ...state(entry) });
    }
  }

  function hidden() {
    if (!hiddenHost || hiddenHost.isDestroyed()) hiddenHost = new BaseWindow({ show: false, width: 1440, height: 1000 });
    return hiddenHost;
  }

  function place(entry, host, bounds, visible) {
    if (!host) {
      host = hidden();
      const size = entry.viewportSpec ?? { width: 1280, height: 800 };
      bounds = { x: 0, y: 0, width: size.width, height: size.height };
      // UI geometry updates must not hide an offscreen view while Playwright is using it.
      visible = Boolean(entry.operationSignal && !entry.operationSignal.aborted);
    }
    if (entry.host !== host) {
      if (entry.host && !entry.host.isDestroyed()) entry.host.contentView.removeChildView(entry.view);
      entry.host = host;
      if (host && !host.isDestroyed()) host.contentView.addChildView(entry.view);
    }
    if (host && bounds) entry.view.setBounds(bounds);
    entry.view.setVisible(Boolean(host && visible));
    if (!host || !wc(entry).getURL() || wc(entry).isCrashed() || wc(entry).isLoadingMainFrame() && !entry.domReady) return;
    const spec = entry.viewportSpec ?? (entry.viewport === 'mobile' ? { width: 390, height: 844 } : entry.viewport === 'desktop' ? { width: 1280, height: 800 } : null);
    const key = [bounds.width, bounds.height, entry.viewport, JSON.stringify(spec)].join(':');
    if (entry.emulation === key) return;
    entry.emulation = key;
    // CDP's viewport scales presentation without changing CSS input coordinates.
    // Electron's native scale also scales hit testing, which offsets Playwright clicks.
    const viewport = entry.viewport === 'fit' ? null : spec;
    const scale = viewport ? Math.min(1, bounds.width / viewport.width, bounds.height / viewport.height) : 1;
    entry.layoutReady = Engine.setViewport(entry, viewport, scale);
    void entry.layoutReady.catch(() => { entry.emulation = ''; });
  }

  function layout() {
    const window = getWindow();
    for (const entry of entries.values()) {
      if (entry.popout && !entry.popout.isDestroyed()) {
        const { width, height } = entry.popout.getContentBounds();
        place(entry, entry.popout, { x: 0, y: 0, width, height }, true);
      } else if (isActive(entry) && geometry && window && !window.isDestroyed()) {
        const [width, height] = window.getContentSize();
        const { x, y } = geometry;
        const bounds = { x, y, width: Math.max(1, Math.min(geometry.width, width - x)), height: Math.max(1, Math.min(geometry.height, height - y)) };
        if (geometry.visible && bounds.width > 1 && bounds.height > 1 && Boolean(wc(entry).getURL() || entry.pendingUrl)) {
          place(entry, window, bounds, true);
        } else {
          place(entry, null, null, false);
        }
      } else {
        place(entry, null, null, false);
      }
    }
  }

  function destroy(entry) {
    entries.delete(entry.id);
    for (const popup of entry.oauthPopups ?? []) {
      try { if (!popup.isDestroyed()) popup.destroy(); } catch {}
    }
    entry.oauthPopups?.clear();
    Engine.dispose(entry);
    if (entry.host && !entry.host.isDestroyed()) entry.host.contentView.removeChildView(entry.view);
    entry.host = null;
    if (entry.popout && !entry.popout.isDestroyed()) entry.popout.destroy();
    if (!wc(entry).isDestroyed()) wc(entry).close();
  }

  function entryFor(threadId, tabId = activeTabs.get(threadId) || 'default', profileId = 'default') {
    if (!/^[\w-]{1,160}$/.test(threadId) || !/^[\w-]{1,100}$/.test(tabId)) throw new Error('预览标签无效');
    const key = threadId + ':' + tabId;
    const existing = entries.get(key);
    if (existing) return existing;
    if ([...entries.values()].filter(item => item.threadId === threadId).length >= 8) throw new Error('每个对话最多打开 8 个预览标签');
    if (entries.size >= 24) {
      const oldest = [...entries.values()].find(item => !item.popout && !isActive(item) && !item.recording);
      if (!oldest) throw new Error('请先关闭一个预览标签');
      destroy(oldest);
    }
    const view = new WebContentsView({
      webPreferences: {
        session: storageFor(profileId),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        navigateOnDragDrop: false,
        webviewTag: false,
        backgroundThrottling: false
      }
    });
    view.setVisible(false);
    const entry = {
      id: key,
      threadId,
      tabId,
      profileId,
      view,
      host: null,
      popout: null,
      oauthPopups: new Set(),
      viewport: 'fit',
      emulation: '',
      revision: 0,
      errors: [],
      pendingUrl: '',
      domReady: false,
      error: '',
      theme: 'system'
    };
    entries.set(key, entry);
    if (!activeTabs.has(threadId)) activeTabs.set(threadId, tabId);

    const contents = wc(entry);
    contents.setWindowOpenHandler(details => {
      const targetUrl = details?.url || '';
      if (!allow(targetUrl)) return { action: 'deny' };
      const wantsOauthPopup = OAUTH_POPUP_RE.test(targetUrl) ||
        (details.disposition === 'new-window' && /(?:width|height)\s*=/.test(details.features || ''));
      if (wantsOauthPopup) {
        const owner = getWindow();
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            parent: owner && !owner.isDestroyed() ? owner : undefined,
            width: 560,
            height: 720,
            show: false,
            autoHideMenuBar: true,
            title: 'DuolaWork · 账号登录',
            webPreferences: {
              session: storageFor(entry.profileId),
              contextIsolation: true,
              sandbox: true,
              nodeIntegration: false,
              webSecurity: true,
              navigateOnDragDrop: false,
              webviewTag: false
            }
          }
        };
      }
      void open(entry.threadId, { url: targetUrl, profileId: entry.profileId }).catch(() => {});
      return { action: 'deny' };
    });

    contents.on('did-create-window', popup => {
      entry.oauthPopups.add(popup);
      if (process.env.DUOLAWORK_V2_HEADLESS !== '1') popup.showInactive();
      const pw = popup.webContents;
      pw.setWindowOpenHandler(() => ({ action: 'deny' }));
      pw.on('will-attach-webview', event => event.preventDefault());
      for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
        pw.on(name, (event, url) => {
          if (!allow(typeof url === 'string' ? url : event.url)) event.preventDefault();
        });
      }
      popup.once('closed', () => {
        entry.oauthPopups.delete(popup);
      });
    });

    contents.on('will-attach-webview', event => event.preventDefault());
    for (const name of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
      contents.on(name, (event, url) => {
        if (!allow(typeof url === 'string' ? url : event.url)) event.preventDefault();
      });
    }
    contents.on('did-start-navigation', details => {
      if (details.isMainFrame) {
        entry.revision++;
        entry.snapshotRefs?.clear();
        if (!details.isSameDocument) {
          entry.domReady = false;
          entry.errors = [];
          entry.error = '';
          entry.pendingUrl = details.url;
        }
        publish(entry);
      }
    });
    contents.on('dom-ready', () => {
      entry.domReady = true;
      entry.error = '';
      publish(entry);
    });
    contents.on('did-stop-loading', () => {
      entry.pendingUrl = '';
      publish(entry);
    });
    contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        entry.pendingUrl = '';
        entry.error = '无法加载此地址';
        publish(entry);
      }
    });
    contents.on('console-message', event => {
      if (event.level === 'error') {
        if (entry.errors.length < 100) entry.errors.push(Engine.redact(event.message).slice(0, 1000));
        publish(entry);
      }
    });
    contents.on('render-process-gone', () => {
      entry.recovering = Engine.resetEngine(entry, true);
      entry.errors.push('预览页已中断');
      entry.error = '请刷新预览页';
      publish(entry);
    });
    layout();
    return entry;
  }

  async function theme(entry, value) {
    await Engine.setTheme(entry, value);
  }

  async function navigate(entry, value, signal) {
    if (!allow(value)) throw new Error('此地址无法在预览中打开');
    entry.pendingUrl = normalizePreviewUrl(value);
    entry.error = '';
    entry.revision++;
    publish(entry);
    const hiddenBefore = !entry.view.getVisible();
    if (hiddenBefore) entry.view.setVisible(true);
    const readiness = new AbortController();
    try {
      await ensureProxy(entry.profileId);
      const ready = once(wc(entry), 'dom-ready', { signal: readiness.signal });
      ready.catch(() => {});
      const loading = wc(entry).loadURL(entry.pendingUrl);
      loading.catch(() => {});
      await Engine.prepare(entry);
      // DOM-ready matches Playwright's domcontentloaded navigation contract.
      // A slow image, video or analytics request must not block an interactive page.
      await Engine.raceDialog(entry, 'navigate', () => Promise.race([loading, ready]));
      signal?.throwIfAborted();
      entry.unresponsive = false;
    } catch (error) {
      if (error.code !== 'ERR_ABORTED') {
        entry.error = '无法加载此地址';
        entry.pendingUrl = '';
        publish(entry);
        throw new Error(entry.error);
      }
    } finally {
      readiness.abort();
      if (hiddenBefore && !wc(entry).isDestroyed()) entry.view.setVisible(false);
    }
    return state(entry);
  }

  function resize(entry, args) {
    const preset = args.mode === 'fill' ? 'fill' : args.preset ?? 'freeform';
    if (preset === 'fill') {
      entry.viewport = 'fit';
      entry.viewportSpec = null;
    } else {
      const original = presets[preset] ?? [Number(args.width) || 728, Number(args.height) || 844];
      let [width, height] = original;
      if (width < 200 || width > 3840 || height < 200 || height > 3840) throw new Error('预览尺寸应在 200–3840 之间');
      if ((args.orientation === 'landscape' && width < height) || (args.orientation === 'portrait' && width > height)) {
        [width, height] = [height, width];
      }
      entry.viewport = preset;
      entry.viewportSpec = { width: Math.round(width), height: Math.round(height) };
    }
    entry.emulation = '';
    layout();
    publish(entry);
    return state(entry);
  }

  async function open(threadId, args, signal) {
    const tabId = args.tabId || (![...entries.values()].some(entry => entry.threadId === threadId) ? 'default' : 'tab_' + randomUUID());
    const profileId = args.profileId || current(threadId)?.profileId || 'default';
    const entry = entryFor(threadId, tabId, profileId);
    activeTabs.set(threadId, tabId);
    if (args.url) await navigate(entry, args.url, signal);
    signal?.throwIfAborted();
    layout();
    publish(entry);
    return state(entry);
  }

  async function command(threadId, action, args = {}) {
    if (action === 'new-tab') return open(threadId, args);
    if (action === 'select-tab') {
      const entry = entries.get(threadId + ':' + args.tabId);
      if (!entry) throw new Error('预览标签不存在');
      activeTabs.set(threadId, entry.tabId);
      layout();
      publish(entry);
      return state(entry);
    }
    if (action === 'close-tab') {
      const entry = entries.get(threadId + ':' + args.tabId);
      if (entry) destroy(entry);
      const next = [...entries.values()].find(item => item.threadId === threadId);
      if (next) activeTabs.set(threadId, next.tabId);
      else activeTabs.delete(threadId);
      layout();
      return state(next, threadId);
    }
    if (!threadId || (threadId !== activeThreadId && !current(threadId)?.popout)) {
      throw new Error('请先打开此对话的预览标签');
    }
    const entry = entryFor(threadId);
    const contents = wc(entry);
    if (action === 'navigate') return navigate(entry, args.url);
    if (action === 'resize') return resize(entry, args);
    if (action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    else if (action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    else if (action === 'reload') contents.reload();
    else if (action === 'stop') contents.stop();
    else if (action === 'viewport' && ['fit', 'desktop', 'mobile', 'tablet'].includes(args.value)) {
      return resize(entry, { preset: args.value === 'fit' ? 'fill' : args.value });
    } else if (action === 'theme') await theme(entry, args.value);
    else if (action === 'popout') {
      if (!entry.popout) {
        entry.popout = new BaseWindow({ title: 'DuolaWork · 网页预览', width: 1100, height: 760 });
        entry.popout.on('resize', layout);
        entry.popout.once('closed', () => {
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

  async function agent(threadId, operation, args = {}) {
    if (operation === 'html_preview') return Engine.htmlPreview(args);
    if (operation === 'status') {
      const entry = args.tabId ? entries.get(threadId + ':' + args.tabId) : current(threadId);
      return state(entry, threadId);
    }
    if (operation === 'open') {
      const tabId = args.tabId || (![...entries.values()].some(entry => entry.threadId === threadId) ? 'default' : 'tab_' + randomUUID());
      const entry = entryFor(threadId, tabId, args.profileId || current(threadId)?.profileId || 'default');
      return Engine.enqueue(entry, async signal => {
        // A new tab never waits for JavaScript in a different, unresponsive tab.
        if (wc(entry).getURL() && !wc(entry).isCrashed() && !entry.unresponsive) await Engine.guards(entry);
        signal.throwIfAborted();
        return open(threadId, { ...args, tabId }, signal);
      });
    }
    const entry = args.tabId ? entries.get(threadId + ':' + args.tabId) : current(threadId);
    if (!entry) throw new Error('请先打开预览地址');
    const contents = wc(entry);
    if (operation !== 'navigate' && (!allow(contents.getURL()) || (operation !== 'dialog' && contents.isLoadingMainFrame() && !entry.domReady))) {
      throw new Error('预览页尚未就绪');
    }
    if (args.revision !== undefined && args.revision !== entry.revision) {
      throw new Error('预览页面已变化，请重新获取快照');
    }
    const revision = entry.revision;
    return Engine.enqueue(entry, async signal => {
      if (operation === 'navigate') {
        if (contents.getURL() && !contents.isCrashed() && !entry.unresponsive && entry.error !== '请刷新预览页') await Engine.guards(entry);
        signal.throwIfAborted();
        return navigate(entry, args.url, signal);
      }
      if (operation === 'resize' || operation === 'set_appearance') {
        await Engine.guards(entry);
        if (operation === 'resize') return resize(entry, args);
        await theme(entry, args.appearance);
        return state(entry);
      }
      const hiddenBefore = entry.host !== getWindow() && !entry.view.getVisible();
      if (hiddenBefore) entry.view.setVisible(true);
      try {
        const result = await Engine.operate(entry, operation, args);
        signal.throwIfAborted();
        if (!['act', 'dialog', 'wait_for'].includes(operation) && revision !== entry.revision) {
          throw new Error('预览页面已变化，请重试');
        }
        publish(entry);
        return { ...result, url: state(entry).url, tabId: entry.tabId, revision };
      } finally {
        if (hiddenBefore && !contents.isDestroyed() && !signal.aborted) entry.view.setVisible(false);
      }
    });
  }

  return {
    command,
    agent,
    state: id => state(current(id), id),
    geometry(id, value) {
      if (id && !/^[\w-]{1,160}$/.test(id)) return;
      if (!id || value == null) {
        if (!id || activeThreadId === id) {
          activeThreadId = '';
          geometry = null;
          layout();
        }
        return;
      }
      const fields = ['x', 'y', 'width', 'height'];
      if (fields.some(field => !Number.isFinite(value[field]))) return;
      activeThreadId = id;
      geometry = Object.fromEntries(fields.map(field => [field, Math.max(0, Math.floor(value[field]))]));
      geometry.visible = value.visible === true;
      entryFor(id);
      layout();
    },
    hide(id) {
      if (id === activeThreadId && geometry) {
        geometry.visible = false;
        layout();
      }
    },
    close() {
      for (const entry of [...entries.values()]) destroy(entry);
      if (hiddenHost && !hiddenHost.isDestroyed()) hiddenHost.destroy();
    }
  };
}

module.exports = { createPreviewRuntime, PARTITION };
