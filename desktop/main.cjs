const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, Menu, Notification, dialog, ipcMain, shell, session, nativeTheme, powerMonitor, powerSaveBlocker } = require('electron');
const { resolveDesktopBootMode } = require('./boot-mode.cjs');
const { handleWillPreventUnload } = require('./mode-switch.cjs');
const { createPreviewRuntime } = require('./preview.cjs');
const { startServerClient } = require('./server-client.cjs');

const testMode = process.env.DUOLAWORK_V2_TEST_MODE === '1';
if (process.env.TMPDIR && /(?:antigravity-tmp|\/\.t3\/)/.test(process.env.TMPDIR)) {
  delete process.env.TMPDIR;
}
const customUserData = process.env.DUOLAWORK_V2_USER_DATA || (process.env.DUOLAWORK_PROFILE === 'dev'
  ? path.join(app.getPath('appData'), 'DuolaWork-dev') : undefined);
app.setName('DuolaWork');
if (customUserData) {
  app.setPath('userData', customUserData);
} else {
  const appDataDir = app.getPath('appData');
  const legacyUserData = path.join(appDataDir, 'Agent Hub');
  const nextUserData = path.join(appDataDir, 'DuolaWork');
  if (fs.existsSync(legacyUserData) && !fs.existsSync(path.join(nextUserData, 'Cookies'))) {
    app.setPath('userData', legacyUserData);
  }
}

const gotLock = testMode ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  console.error('[desktop] another instance holds single-instance lock, exiting.');
  app.quit();
  process.exit(0);
}

const rootDir = path.resolve(__dirname, '..');
const serverModulePath = path.join(rootDir, 'dist', 'server', 'app.mjs');
const buildInfoPath = path.join(rootDir, 'dist', 'build-info.json');
const iconPngPath = path.join(__dirname, 'assets', 'DuolaWork.png');

let mainWindow = null;
const popoutWindows = new Map();
let currentThemeMode = 'light';
let duolaApp = null;
let activeAppUrl = '';
let shuttingDown = false;
let currentRuntimeInfo = { mode: 'local', cloudUrl: '', clientConfigPath: '' };
let powerBlockerId = null;
let previewRuntime = null;
let activeDesktopThreadId = '';
let pendingNoticeTarget = null;
let activeSoundProc = null;

function clampSoundVolume(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0.4;
  return Math.round(Math.min(1, Math.max(0.1, num)) * 100) / 100;
}

function playDesktopNotificationSound(sound, kind, volume) {
  const hiddenForTest = process.env.DUOLAWORK_V2_HEADLESS === '1';
  if (testMode || hiddenForTest || process.platform !== 'darwin') return;
  if (sound !== 'soft' && sound !== 'drop' && sound !== 'breeze') return;
  const fileName = kind === 'approval' ? `dw_${sound}_approval.wav` : `dw_${sound}.wav`;
  const soundPath = [
    path.join(rootDir, 'dist', 'web', 'sounds', fileName),
    path.join(rootDir, 'src', 'web', 'public', 'sounds', fileName)
  ].find((candidate) => fs.existsSync(candidate));
  if (!soundPath) return;
  const vol = clampSoundVolume(volume);
  if (activeSoundProc) {
    try {
      activeSoundProc.kill();
    } catch {
      // ignore
    }
    activeSoundProc = null;
  }
  try {
    const proc = spawn('/usr/bin/afplay', ['-v', String(vol), soundPath], {
      stdio: 'ignore',
      detached: true
    });
    activeSoundProc = proc;
    proc.once('exit', () => {
      if (activeSoundProc === proc) activeSoundProc = null;
    });
    proc.once('error', () => {
      if (activeSoundProc === proc) activeSoundProc = null;
    });
    proc.unref();
  } catch {
    activeSoundProc = null;
  }
}

function showDesktopNotification(notice) {
  const hiddenForTest = process.env.DUOLAWORK_V2_HEADLESS === '1';
  if (testMode || hiddenForTest || !Notification || !Notification.isSupported()) {
    return { ok: false, skipped: true };
  }
  const noticeId = typeof notice?.id === 'string' ? notice.id : '';
  const threadId = typeof notice?.threadId === 'string' ? notice.threadId : '';
  const cardId = typeof notice?.cardId === 'string' ? notice.cardId : '';
  const isTestNotice = noticeId.startsWith('device:test:');
  if (!isTestNotice && mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && threadId && threadId === activeDesktopThreadId) {
    return { ok: true, suppressed: true };
  }
  const sound = ['soft', 'drop', 'breeze', 'system', 'silent'].includes(notice?.sound) ? notice.sound : 'soft';
  const volume = clampSoundVolume(notice?.soundVolume);
  const notification = new Notification({
    title: typeof notice?.title === 'string' && notice.title.trim() ? notice.title.trim().slice(0, 120) : 'DuolaWork',
    body: typeof notice?.body === 'string' ? notice.body.trim().slice(0, 180) : '',
    silent: sound !== 'system'
  });
  notification.on('click', () => {
    const target = threadId ? { threadId, ...(cardId ? { cardId } : {}) } : null;
    if (!mainWindow || mainWindow.isDestroyed()) {
      pendingNoticeTarget = target;
      if (activeAppUrl) createMainWindow(activeAppUrl, readBuildInfo(), currentThemeMode);
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (target && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('dw2:open-notice', target);
    }
  });
  notification.show();
  playDesktopNotificationSound(sound, notice?.kind, volume);
  return { ok: true, shown: true };
}

function syncPowerSaveBlocker(policy) {
  const shouldPrevent = Boolean(policy && policy.active && policy.preventSleep);
  if (shouldPrevent && powerBlockerId === null) {
    try {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    } catch {
      powerBlockerId = null;
    }
  } else if (!shouldPrevent && powerBlockerId !== null) {
    try {
      powerSaveBlocker.stop(powerBlockerId);
    } catch {
      // ignore
    }
    powerBlockerId = null;
  }
}

function applyWindowTheme(theme) {
  const mode = theme === 'dark' ? 'dark' : 'light';
  currentThemeMode = mode;
  try {
    nativeTheme.themeSource = mode;
  } catch {
    // ignore headless/unsupported fallback
  }
  const bg = mode === 'dark' ? '#111318' : '#ffffff';
  const windows = [mainWindow, ...popoutWindows.values()];
  for (const w of windows) {
    if (w && !w.isDestroyed()) {
      try {
        w.setBackgroundColor(bg);
      } catch {
        // ignore if window already disposing
      }
    }
  }
}

function readBuildInfo() {
  try {
    if (fs.existsSync(buildInfoPath)) {
      return JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
    }
  } catch {
    // ignore missing build-info
  }
  return { id: 'dev', version: require('../package.json').version };
}

function readClientConfig(clientConfigPath) {
  try {
    if (fs.existsSync(clientConfigPath)) {
      return JSON.parse(fs.readFileSync(clientConfigPath, 'utf8'));
    }
  } catch {
    // ignore malformed config
  }
  return null;
}

function writeClientConfigMode(clientConfigPath, mode, cloudUrl) {
  fs.mkdirSync(path.dirname(clientConfigPath), { recursive: true, mode: 0o700 });
  const prev = readClientConfig(clientConfigPath) || {};
  const next = {
    ...prev,
    mode,
    ...(cloudUrl ? { serverUrl: cloudUrl } : {})
  };
  fs.writeFileSync(clientConfigPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
}

function buildAppMenu(runtimeInfo = { mode: 'local', cloudUrl: '', clientConfigPath: '' }) {
  currentRuntimeInfo = runtimeInfo;
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: 'DuolaWork',
            submenu: [
              { role: 'about', label: '关于 DuolaWork' },
              { type: 'separator' },
              { role: 'hide', label: '隐藏' },
              { role: 'hideOthers', label: '隐藏其他' },
              { role: 'unhide', label: '全部显示' },
              { type: 'separator' },
              { role: 'quit', label: '退出 DuolaWork' }
            ]
          }
        ]
      : []),
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '刷新' },
        { role: 'forceReload', label: '强制刷新' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { role: 'close', label: '关闭窗口' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function waitForRenderedBuildId(win, expectedId) {
  const deadline = Date.now() + 18_000;
  while (Date.now() < deadline && !win.isDestroyed()) {
    try {
      const rendered = await win.webContents.executeJavaScript(
        'document.querySelector("[data-build-id]")?.getAttribute("data-build-id") || ""',
        true
      );
      if (rendered && rendered !== 'dev' && (!expectedId || rendered === expectedId)) {
        return rendered;
      }
    } catch {
      // retry while page mounts
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  try {
    return await win.webContents.executeJavaScript(
      'document.querySelector("[data-build-id]")?.getAttribute("data-build-id") || ""',
      true
    );
  } catch {
    return '';
  }
}

function createMainWindow(url, buildInfo, initialTheme = 'light') {
  const hiddenForTest = process.env.DUOLAWORK_V2_HEADLESS === '1';
  const win = new BrowserWindow({
    width: 1450,
    height: 980,
    minWidth: 1080,
    minHeight: 720,
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: initialTheme === 'dark' ? '#111318' : '#ffffff',
    title: 'DuolaWork',
    icon: fs.existsSync(iconPngPath) ? iconPngPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      ...(hiddenForTest ? { offscreen: true } : {})
    }
  });

  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (/^https?:\/\//i.test(targetUrl)) {
      void shell.openExternal(targetUrl);
    }
    return { action: 'deny' };
  });
  win.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) previewRuntime?.geometry('', null);
  });

  win.webContents.on('will-prevent-unload', (event) => {
    previewRuntime?.geometry('', null);
    handleWillPreventUnload({
      event,
      showConfirmDialog: () =>
        dialog.showMessageBoxSync(win, {
          type: 'question',
          message: '当前有未发送草稿或未保存修改',
          detail: '关闭或退出会放弃未保存的内容。',
          buttons: ['继续编辑', '放弃修改'],
          defaultId: 0,
          cancelId: 0
        }),
      onCancel: () => {}
    });
  });

  win.once('ready-to-show', () => {
    if (!hiddenForTest && !win.isDestroyed()) {
      win.show();
      win.focus();
    }
  });

  win.webContents.once('did-finish-load', async () => {
    const renderedId = await waitForRenderedBuildId(win, buildInfo.id);
    const evidenceFile = process.env.DUOLAWORK_V2_LAUNCH_EVIDENCE;
    if (evidenceFile && !win.isDestroyed()) {
      await new Promise((r) => setTimeout(r, 450));
      try {
        const img = await Promise.race([
          win.webContents.capturePage(),
          new Promise((_resolve, reject) =>
            setTimeout(() => reject(new Error('capturePage timeout')), 5000)
          )
        ]);
        if (img && !img.isEmpty()) {
          fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
          fs.writeFileSync(evidenceFile, img.toPNG());
        } else {
          console.error('[desktop] launch screenshot captured empty image');
        }
      } catch (err) {
        console.error('[desktop] launch screenshot capture failed:', err);
      }
    }
    if (duolaApp) {
      duolaApp.setDesktopReady(renderedId || buildInfo.id);
    }
    if (pendingNoticeTarget && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('dw2:open-notice', pendingNoticeTarget);
      pendingNoticeTarget = null;
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      previewRuntime?.geometry('', null);
      previewRuntime?.close();
    }
  });

  mainWindow = win;
  activeAppUrl = url;
  void win.loadURL(url);
  return win;
}

async function shutdownCleanly() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (activeSoundProc) {
    try {
      activeSoundProc.kill();
    } catch {
      // ignore
    }
    activeSoundProc = null;
  }
  syncPowerSaveBlocker({ active: false, preventSleep: false });
  previewRuntime?.close();
  if (duolaApp) {
    try {
      await Promise.race([
        duolaApp.close(),
        new Promise((r) => setTimeout(r, 10000))
      ]);
    } catch {
      // ignore close errors
    }
  }
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else if (activeAppUrl) {
    createMainWindow(activeAppUrl, readBuildInfo());
  } else if (duolaApp) {
    const port = Number(process.env.DUOLAWORK_V2_PORT || 8780);
    createMainWindow(`http://127.0.0.1:${port}`, readBuildInfo());
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || testMode) {
    app.quit();
  }
});

app.on('will-quit', async (event) => {
  if (!shuttingDown) {
    event.preventDefault();
    await shutdownCleanly();
    app.exit(0);
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    app.quit();
  });
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin' && app.dock && fs.existsSync(iconPngPath)) {
    try {
      app.dock.setIcon(iconPngPath);
    } catch {
      // ignore dock icon fallback
    }
  }

  const buildInfo = readBuildInfo();
  const { connectDesktopHost, runtimeProfile, normalizePreviewUrl, previewIsLoopback, shareablePreviewUrl } =
    await import(pathToFileURL(serverModulePath).href);
  previewRuntime = createPreviewRuntime({ getWindow: () => mainWindow, getAppUrl: () => activeAppUrl,
    normalizePreviewUrl, previewIsLoopback, shareablePreviewUrl });
  const boot = resolveDesktopBootMode();
  buildAppMenu({ mode: boot.mode, cloudUrl: '', clientConfigPath: '' });

  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    const allowed = permission === 'clipboard-read' || permission === 'clipboard-sanitized-write';
    callback(allowed);
  });

  const allowedIpcOrigins = new Set(['http://127.0.0.1']);
  const isAllowedSender = (event) => {
    try {
      const senderUrl = event.senderFrame?.url || event.sender?.getURL?.() || '';
      if (senderUrl.startsWith('http://127.0.0.1:')) return true;
      const origin = new URL(senderUrl).origin;
      return allowedIpcOrigins.has(origin);
    } catch {
      return false;
    }
  };

  function isPreviewSender(event) {
    if (!activeAppUrl || event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) return false;
    try { return new URL(event.senderFrame.url).origin === new URL(activeAppUrl).origin; }
    catch { return false; }
  }
  ipcMain.on('dw2:preview-visibility', (event, id, rect) => {
    if (!isPreviewSender(event)) return;
    try {
      if (rect === false) previewRuntime.hide(id);
      else previewRuntime.geometry(id, rect);
    } catch { /* The renderer can retry the layout after closing a preview. */ }
  });
  ipcMain.handle('dw2:preview-command', async (event, id, action, args) => {
    if (!isPreviewSender(event) || typeof id !== 'string' ||
      !['navigate','back','forward','reload','stop','viewport','theme','popout','status','resize','new-tab','select-tab','close-tab'].includes(action)) {
      return { error: '预览请求无效' };
    }
    try { return await previewRuntime.command(id, action, args); }
    catch (error) { return { error: error.message }; }
  });

  ipcMain.handle('dw2:choose-directory', async (event, defaultPath) => {
    if (!isAllowedSender(event)) return null;
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择工作目录',
      defaultPath: typeof defaultPath === 'string' && defaultPath.trim() ? defaultPath : os.homedir(),
      properties: ['openDirectory', 'createDirectory']
    });
    return result.canceled || !result.filePaths?.length ? null : result.filePaths[0];
  });

  ipcMain.handle('dw2:set-theme', (event, theme) => {
    if (!isAllowedSender(event)) return { ok: false };
    applyWindowTheme(theme === 'dark' ? 'dark' : 'light');
    return { ok: true };
  });

  ipcMain.handle('dw2:get-runtime-mode', (event) => {
    if (!isAllowedSender(event)) return { ok: false };
    return { ok: true, mode: boot.mode, cloudUrl: '' };
  });

  ipcMain.on('dw2:active-thread', (event, threadId) => {
    if (!isAllowedSender(event)) return;
    activeDesktopThreadId = typeof threadId === 'string' ? threadId : '';
  });

  ipcMain.handle('dw2:show-notification', (event, notice) => {
    if (!isAllowedSender(event)) return { ok: false };
    return showDesktopNotification(notice);
  });

  ipcMain.handle('dw2:set-always-on-top', (event, flag) => {
    if (!isAllowedSender(event)) return { ok: false };
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (!senderWin || senderWin.isDestroyed()) return { ok: false };
    const next = Boolean(flag);
    senderWin.setAlwaysOnTop(next, 'floating');
    return { ok: true, alwaysOnTop: next };
  });

  function openPopout(opts) {
    const rawPath = typeof opts?.path === 'string' ? opts.path.trim() : '';
    if (!rawPath || !rawPath.startsWith('/')) return { ok: false };
    const baseUrl = activeAppUrl;
    if (!baseUrl) return { ok: false };
    let targetUrl = '';
    try {
      const resolved = new URL(rawPath, baseUrl);
      const baseOrigin = new URL(baseUrl).origin;
      if (resolved.origin !== baseOrigin) return { ok: false };
      targetUrl = resolved.toString();
    } catch {
      return { ok: false };
    }

    const key = typeof opts?.key === 'string' && opts.key.trim() ? opts.key.trim() : 'reader-workspace';
    const existing = popoutWindows.get(key);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      if (opts?.tabPayload && !existing.webContents.isDestroyed()) {
        existing.webContents.send('dw2:reader-open-tab', opts.tabPayload);
      }
      return { ok: true, reused: true };
    }

    const width = Math.max(680, Math.min(1600, Number(opts?.width) || 1160));
    const height = Math.max(520, Math.min(1200, Number(opts?.height) || 820));
    const win = new BrowserWindow({
      width,
      height,
      minWidth: 640,
      minHeight: 480,
      show: false,
      backgroundColor: currentThemeMode === 'dark' ? '#111318' : '#ffffff',
      title: typeof opts?.title === 'string' && opts.title.trim() ? `${opts.title.trim()} · DuolaWork` : 'DuolaWork 阅读器',
      icon: fs.existsSync(iconPngPath) ? iconPngPath : undefined,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    win.webContents.setWindowOpenHandler(({ url: extUrl }) => {
      if (/^https?:\/\//i.test(extUrl)) {
        void shell.openExternal(extUrl);
      }
      return { action: 'deny' };
    });

    // The reader handles Cmd/Ctrl+W itself so only the active tab closes.
    win.webContents.on('before-input-event', (_event, input) => {
      const closeTab = (input.meta || input.control) && !input.shift && !input.alt && input.key.toLowerCase() === 'w';
      win.webContents.setIgnoreMenuShortcuts(closeTab);
    });

    win.webContents.on('will-prevent-unload', (event) => {
      handleWillPreventUnload({
        event,
        showConfirmDialog: () =>
          dialog.showMessageBoxSync(win, {
            type: 'question',
            message: '文档还有未保存的修改',
            detail: '关闭或重新载入窗口会放弃这些修改。',
            buttons: ['继续编辑', '放弃修改'],
            defaultId: 0,
            cancelId: 0
          }),
        onCancel: () => {}
      });
    });

    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) {
        win.show();
        win.focus();
      }
    });

    win.on('closed', () => {
      if (popoutWindows.get(key) === win) {
        popoutWindows.delete(key);
      }
    });

    popoutWindows.set(key, win);
    void win.loadURL(targetUrl);
    return { ok: true, reused: false };
  }
  ipcMain.handle('dw2:open-popout', (event, opts) => isAllowedSender(event) ? openPopout(opts) : { ok: false });

  ipcMain.handle('dw2:reveal-in-folder', (event, rawPath) => {
    if (!isAllowedSender(event) || typeof rawPath !== 'string') return { ok: false, error: '无效的路径请求' };
    const clean = rawPath.trim();
    if (!path.isAbsolute(clean)) return { ok: false, error: '仅支持绝对路径定位' };
    try {
      const real = fs.realpathSync(clean);
      shell.showItemInFolder(real);
      return { ok: true, path: real };
    } catch {
      return { ok: false, error: '文件或目录不存在' };
    }
  });

  const profile = runtimeProfile();
  duolaApp = await startServerClient({ rootDir, execPath: process.execPath, profile, buildInfo, connectDesktopHost,
    handler: async (method, args) => {
      switch (method) {
        case 'desktop.chooseDirectory': {
          if (!mainWindow || mainWindow.isDestroyed()) throw new Error('请先打开 DuolaWork 窗口');
          const result = await dialog.showOpenDialog(mainWindow, { title: '选择工作目录',
            defaultPath: args.defaultPath || os.homedir(), properties: ['openDirectory', 'createDirectory'] });
          return result.canceled || !result.filePaths?.length ? null : result.filePaths[0];
        }
        case 'desktop.setTheme': applyWindowTheme(args.theme); return { ok: true };
        case 'desktop.notify': return showDesktopNotification(args);
        case 'desktop.openPopout': return openPopout(args);
        case 'desktop.syncPowerSaveBlocker': syncPowerSaveBlocker(args); return { ok: true };
        case 'preview.command': return previewRuntime.command(args.threadId, args.action, args.args);
        case 'preview.agent': return previewRuntime.agent(args.threadId, args.operation, args.args);
        default: throw new Error('桌面端不支持此操作');
      }
    }
  });
  const { url, theme: initialTheme } = duolaApp;
  applyWindowTheme(initialTheme);
  if (!testMode && !profile.dev) {
    powerMonitor.on('resume', () => duolaApp?.remoteAccess?.reconnectRelay());
    powerMonitor.on('unlock-screen', () => duolaApp?.remoteAccess?.reconnectRelay());
  }

  createMainWindow(url, buildInfo, initialTheme);

  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createMainWindow(url, buildInfo);
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}).catch((err) => {
  console.error('[desktop] failed to boot DuolaWork:', err);
  process.exit(1);
});
