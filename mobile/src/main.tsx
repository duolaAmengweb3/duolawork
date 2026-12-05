import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App as NativeApp } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import type { PopoutTarget } from '../../src/web/lib/popout.js';
import {
  clientRequest,
  isPrivateWorkbenchHost,
  normalizeLoginCode,
  normalizeWorkbenchAddress,
  parseMobilePairInput,
  pingWorkbench,
  readSessionStatus,
  resolveBestEndpoint,
  signIn,
  type Health,
  type WorkbenchProfile
} from './connection.js';
import { QrScanner } from './qr-scanner.js';
import { SecureSession } from './secure-session.js';
import type { SseDisconnectReason } from './sse.js';
import { installTransport } from './transport.js';
import {
  canInstallPackages,
  checkWorkbenchUpdate,
  formatApkSize,
  getInstalledAppVersion,
  installAvailableUpdate,
  retryInstallAfterPermission,
  type AvailableUpdate,
  type InstalledAppInfo
} from './app-updater.js';
import '../../src/web/styles.css';
import '../../src/web/styles/reader.css';
import '../../src/web/styles/conversation-controls.css';
import '../../src/web/styles/workbench-tools.css';
import './shell.css';

const Workbench = React.lazy(() => import('../../src/web/App.js').then(module => ({ default: module.App })));
const Reader = React.lazy(() => import('../../src/web/DocumentPopoutView.js').then(module => ({ default: module.DocumentPopoutView })));
const profileKey = 'workbench-profiles-v1';
const lastProfileKey = 'lastActiveProfileId';
const dismissedUpdateKey = 'dismissed-update-version-code-v1';
const updateCheckInterval = 6 * 60 * 60_000;
const native = Capacitor.isNativePlatform();
const expiredMessage = '此工作台的登录已失效，请重新登录';

type IsCurrent = () => boolean;
type EditorState = { mode: 'manual' | 'edit'; id: string; name: string; address: string };

async function readPreference(key: string) {
  return native ? (await Preferences.get({ key })).value : localStorage.getItem(key);
}

async function writePreference(key: string, value: string | null) {
  if (native) {
    if (value === null) await Preferences.remove({ key });
    else await Preferences.set({ key, value });
  } else if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}

async function readProfiles(): Promise<WorkbenchProfile[]> {
  const raw = await readPreference(profileKey);
  const items = JSON.parse(raw || '[]') as WorkbenchProfile[];
  return Array.isArray(items)
    ? items.filter(profile => {
        try {
          if (
            typeof profile.id !== 'string' ||
            typeof profile.name !== 'string' ||
            normalizeWorkbenchAddress(profile.address) !== profile.address
          ) {
            return false;
          }
          if (profile.lanAddress !== undefined) {
            if (typeof profile.lanAddress !== 'string' || normalizeWorkbenchAddress(profile.lanAddress) !== profile.lanAddress) {
              delete profile.lanAddress;
            }
          }
          return true;
        } catch {
          return false;
        }
      })
    : [];
}

function deriveWorkbenchName(address: string, preferredName?: string, health?: Health): string {
  const cleanPreferred = String(preferredName ?? '').trim().slice(0, 70);
  if (cleanPreferred) return cleanPreferred;
  const serverName = String(health?.workbenchName ?? '').trim().slice(0, 70);
  if (serverName && serverName !== 'DuolaWork') return serverName;
  return new URL(address).host;
}

function makeProfileId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function MobileShell() {
  const [profiles, setProfiles] = useState<WorkbenchProfile[]>();
  const profileList = useRef<WorkbenchProfile[]>([]);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [pasteMode, setPasteMode] = useState(false);
  const [pasteInput, setPasteInput] = useState('');
  const [active, setActive] = useState<WorkbenchProfile>();
  const [reader, setReader] = useState<PopoutTarget>();
  const [login, setLogin] = useState<WorkbenchProfile>();
  const [retry, setRetry] = useState<WorkbenchProfile>();
  const [method, setMethod] = useState<'password' | 'code'>('password');
  const [credential, setCredential] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);
  const [offlineReason, setOfflineReason] = useState<SseDisconnectReason | null>(null);
  const [error, setError] = useState('');
  const [installedApp, setInstalledApp] = useState<InstalledAppInfo | null>(null);
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updatePhase, setUpdatePhase] = useState<'idle' | 'checking' | 'downloading' | 'installing' | 'permission_required'>('idle');
  const [updateProgress, setUpdateProgress] = useState(0);
  const [updateNotice, setUpdateNotice] = useState('');
  const lastUpdateCheck = useRef<{ target: string; at: number } | null>(null);
  const updateActionLockRef = useRef(false);
  const updatePhaseRef = useRef(updatePhase);
  updatePhaseRef.current = updatePhase;
  const transport = useRef<ReturnType<typeof installTransport> | undefined>(undefined);
  const storageQueue = useRef(Promise.resolve());
  const requestId = useRef(0);
  const running = useRef(false);

  const storage = <T,>(job: () => Promise<T>) => {
    const operation = storageQueue.current.then(job);
    storageQueue.current = operation.then(() => {}, () => {});
    return operation;
  };
  const showProfiles = (next: WorkbenchProfile[]) => {
    profileList.current = next;
    setProfiles(next);
  };
  const saveProfiles = async (next: WorkbenchProfile[]) => {
    await writePreference(profileKey, JSON.stringify(next));
    showProfiles(next);
  };
  const clearSession = (profile: WorkbenchProfile) =>
    storage(async () => {
      try {
        await SecureSession.removeToken(profile);
      } finally {
        if ((await readPreference(lastProfileKey)) === profile.id) {
          await writePreference(lastProfileKey, null);
        }
      }
    });

  const resetOverlayStates = () => {
    setEditor(null);
    setPasteMode(false);
    setPasteInput('');
  };

  const returnToProfiles = () => {
    requestId.current++;
    running.current = false;
    transport.current?.close();
    transport.current = undefined;
    setActive(undefined);
    setReader(undefined);
    setLogin(undefined);
    setRetry(undefined);
    setCredential('');
    setShowPassword(false);
    resetOverlayStates();
    setBusy(false);
    setRestoring(false);
    setReconnecting(false);
    setOfflineReason(null);
    setError('');
    lastUpdateCheck.current = null;
    updateActionLockRef.current = false;
    setAvailableUpdate(null);
    setUpdateDismissed(false);
    setUpdatePhase('idle');
    setUpdateProgress(0);
    setUpdateNotice('');
    try {
      sessionStorage.removeItem('dw2-thread');
    } catch {
      /* Optional browser storage. */
    }
  };

  const run = async (job: (current: IsCurrent) => Promise<void>, keepMessage = false) => {
    if (running.current) return;
    running.current = true;
    const id = ++requestId.current;
    const current = () => requestId.current === id;
    setBusy(true);
    if (!keepMessage) setError('');
    try {
      await job(current);
    } catch (cause) {
      if (current()) setError((cause as Error).message);
    } finally {
      if (current()) {
        running.current = false;
        setBusy(false);
      }
    }
  };

  const showLogin = (profile: WorkbenchProfile, message = '') => {
    setMethod('password');
    setCredential('');
    setShowPassword(false);
    setRetry(undefined);
    resetOverlayStates();
    setLogin(profile);
    setError(message);
  };

  const attach = async (
    profile: WorkbenchProfile,
    token: string | null,
    current: IsCurrent,
    saveToken = false,
    initialEndpoint?: string
  ) => {
    const activeEndpoint = initialEndpoint || profile.address;
    const alternateAddress = activeEndpoint === profile.address ? profile.lanAddress : profile.address;
    await storage(async () => {
      if (!current()) return;
      if (saveToken && token) {
        try {
          await SecureSession.setToken(profile, token);
        } catch {
          await clientRequest(activeEndpoint, '/api/v2/auth/logout', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'X-DuolaWork-Client': 'mobile-app' },
            signal: AbortSignal.timeout(4_000)
          }).catch(() => {});
          throw new Error('暂时无法安全保存登录，请重试。');
        }
      }
      await saveProfiles(
        profileList.current.map(item =>
          item.id === profile.id ? { ...item, lastConnectedAt: new Date().toISOString() } : item
        )
      );
      await writePreference(lastProfileKey, profile.id);
    });
    if (!current()) return;
    let next: ReturnType<typeof installTransport>;
    const isCurrent = () => transport.current === next;
    next = installTransport(activeEndpoint, token, {
      alternateAddress,
      ended: reason => {
        if (!isCurrent()) return;
        returnToProfiles();
        showLogin(profile, reason === 'revoked' ? expiredMessage : '');
        void run(async () => {
          try {
            await clearSession(profile);
          } catch {
            throw new Error('暂时无法清除设备上的登录记录，请重新登录。');
          }
        }, true);
      },
      connectionChanged: (online, reason) => {
        if (!isCurrent()) return;
        setReconnecting(!online);
        setOfflineReason(online ? null : (reason ?? 'network'));
      },
      onEndpointChanged: (_nextEndpoint, discoveredLanUrl) => {
        if (!isCurrent() || !discoveredLanUrl) return;
        void storage(async () => {
          const currentSaved = profileList.current.find(item => item.id === profile.id);
          if (!currentSaved || currentSaved.lanAddress === discoveredLanUrl) return;
          const updated = profileList.current.map(item =>
            item.id === profile.id ? { ...item, lanAddress: discoveredLanUrl } : item
          );
          await saveProfiles(updated);
          if (isCurrent()) {
            setActive(prev => (prev && prev.id === profile.id ? { ...prev, lanAddress: discoveredLanUrl } : prev));
          }
        }).catch(() => {});
      },
      openReader: setReader,
      closeReader: () => setReader(undefined),
      error: setError
    });
    transport.current = next;
    setActive(profile);
    setLogin(undefined);
    resetOverlayStates();
    setCredential('');
    setShowPassword(false);
    setRetry(undefined);
    setReconnecting(false);
    setOfflineReason(null);
    setError('');
  };

  const upsertSavedProfile = async (
    address: string,
    preferredName?: string,
    health?: Health,
    lanAddress?: string
  ): Promise<WorkbenchProfile> => {
    return storage(async () => {
      const existing = profileList.current.find(item => item.address === address);
      const next: WorkbenchProfile = existing
        ? {
            ...existing,
            ...(lanAddress !== undefined ? { lanAddress } : {}),
            name: preferredName?.trim()
              ? deriveWorkbenchName(address, preferredName, health)
              : existing.name === new URL(address).host && health
                ? deriveWorkbenchName(address, undefined, health)
                : existing.name
          }
        : {
            id: makeProfileId(),
            address,
            ...(lanAddress ? { lanAddress } : {}),
            name: deriveWorkbenchName(address, preferredName, health)
          };
      const updated = existing
        ? profileList.current.map(item => (item.id === existing.id ? next : item))
        : [...profileList.current, next];
      await saveProfiles(updated);
      return next;
    });
  };

  const connect = async (profile: WorkbenchProfile, current: IsCurrent) => {
    try {
      const { endpoint, health } = await resolveBestEndpoint(profile);
      if (!current()) return;
      if (!health.authRequired) {
        await attach(profile, null, current, false, endpoint);
        return;
      }
      const token = await storage(() => SecureSession.getToken(profile)).catch(() => {
        throw new Error('暂时无法读取此设备的安全登录记录，请重试。');
      });
      if (!current()) return;
      if (!token) {
        showLogin(profile);
        return;
      }
      const response = await clientRequest(endpoint, '/api/v2/auth/status', {
        headers: { Authorization: 'Bearer ' + token, 'X-DuolaWork-Client': 'mobile-app' },
        signal: AbortSignal.timeout(8_000)
      }).catch(() => {
        throw new Error('暂时无法验证工作台的登录状态，请重试。');
      });
      const authenticated = await readSessionStatus(response);
      if (!current()) return;
      if (authenticated) {
        await attach(profile, token, current, false, endpoint);
      } else {
        await clearSession(profile);
        if (current()) showLogin(profile, expiredMessage);
      }
    } catch (cause) {
      if (current()) setRetry(profile);
      throw cause;
    }
  };

  const connectFromInput = async (rawInput: string, current: IsCurrent) => {
    const parsed = parseMobilePairInput(rawInput);
    const { endpoint, health } =
      parsed.kind === 'pair' && parsed.lan
        ? await resolveBestEndpoint({ address: parsed.address, lanAddress: parsed.lan })
        : { endpoint: parsed.address, health: await pingWorkbench(parsed.address) };
    if (!current()) return;

    const profile = await upsertSavedProfile(
      parsed.address,
      parsed.kind === 'pair' ? parsed.name : undefined,
      health,
      parsed.kind === 'pair' ? parsed.lan : undefined
    );
    if (!current()) return;

    if (!health.authRequired) {
      await attach(profile, null, current, false, endpoint);
      return;
    }

    if (parsed.kind === 'address') {
      await connect(profile, current);
      return;
    }

    const { deviceName } = await SecureSession.getDeviceInfo().catch(() => {
      throw new Error('暂时无法读取此设备的信息，请重试。');
    });
    if (!current()) return;

    try {
      const token = await signIn(endpoint, 'code', parsed.code, deviceName);
      if (current()) await attach(profile, token, current, true, endpoint);
    } catch (cause) {
      if (!current()) return;
      const msg = (cause as Error).message || '';
      if (/无效|过期|expired|invalid/i.test(msg)) {
        showLogin(profile, '配对码已过期，请在电脑端刷新二维码重扫，或直接输入密码登录');
      } else {
        showLogin(profile, msg);
      }
    }
  };

  const handleInboundPairingUrl = (url: string) => {
    if (!/^duolawork:/i.test(url)) return;
    requestId.current++;
    running.current = false;
    transport.current?.close();
    transport.current = undefined;
    setActive(undefined);
    setReader(undefined);
    setLogin(undefined);
    setRetry(undefined);
    setRestoring(false);
    void run(current => connectFromInput(url, current));
  };

  const triggerQrScan = () => {
    void run(async current => {
      const res = await QrScanner.scan();
      if (!current() || res.cancelled || !res.content) return;
      await connectFromInput(res.content, current);
    });
  };

  const triggerPhotoScan = () => {
    void run(async current => {
      const res = await QrScanner.scanFromPhoto();
      if (!current() || res.cancelled || !res.content) return;
      await connectFromInput(res.content, current);
    });
  };

  useEffect(() => {
    void run(async current => {
      try {
        const [saved, last, launch] = await Promise.all([
          readProfiles(),
          readPreference(lastProfileKey),
          native ? NativeApp.getLaunchUrl().catch(() => null) : Promise.resolve(null)
        ]);
        if (!current()) return;
        showProfiles(saved);
        if (launch?.url && /^duolawork:/i.test(launch.url)) {
          await connectFromInput(launch.url, current);
          return;
        }
        const profile = saved.find(item => item.id === last);
        if (profile) await connect(profile, current);
      } catch (cause) {
        if (!profileList.current.length && current()) {
          showProfiles([]);
          if (!(cause instanceof Error) || /读取|存储/.test(cause.message)) {
            throw new Error('无法读取先前保存的工作台。');
          }
        }
        throw cause;
      } finally {
        if (current()) setRestoring(false);
      }
    });
    return () => transport.current?.close();
  }, []);

  useEffect(() => {
    void getInstalledAppVersion().then(setInstalledApp);
  }, []);

  useEffect(() => {
    if (!active || !installedApp || reconnecting) return;
    const targetKey = `${active.id}:${active.address}`;
    const lifetime = new AbortController();
    let checking = false;
    const check = async () => {
      const last = lastUpdateCheck.current;
      if (checking || document.hidden || !navigator.onLine || updateActionLockRef.current ||
          (last?.target === targetKey && Date.now() - last.at < updateCheckInterval)) return;
      checking = true;
      try {
        const [result, dismissedRaw] = await Promise.all([
          checkWorkbenchUpdate(active.address, path => window.fetch(path, {
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)])
          }), installedApp),
          readPreference(dismissedUpdateKey)
        ]);
        if (lifetime.signal.aborted || updateActionLockRef.current || updatePhaseRef.current === 'permission_required') return;
        lastUpdateCheck.current = { target: targetKey, at: Date.now() };
        if (result.status === 'available') {
          setAvailableUpdate(result.update);
          setUpdateDismissed(!result.update.mandatory && dismissedRaw === String(result.update.versionCode));
          setUpdatePhase('idle');
          setUpdateProgress(0);
          setUpdateNotice('');
        } else {
          setAvailableUpdate(null);
          setUpdateDismissed(false);
        }
      } catch {
        // A temporary connection failure leaves the next foreground check eligible.
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = setInterval(check, updateCheckInterval);
    window.addEventListener('dw-update-foreground', check);
    return () => {
      lifetime.abort();
      clearInterval(timer);
      window.removeEventListener('dw-update-foreground', check);
    };
  }, [active?.id, active?.address, installedApp, reconnecting]);

  const checkSavedUpdate = async (target: WorkbenchProfile, installed: InstalledAppInfo) => {
    const { endpoint, health } = await resolveBestEndpoint(target);
    const token = health.authRequired
      ? await storage(() => SecureSession.getToken(target)).catch(() => null)
      : null;
    if (health.authRequired && !token) throw new Error('请先登录一个工作台后再检查更新');
    return checkWorkbenchUpdate(endpoint, path => clientRequest(endpoint, path, {
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        'X-DuolaWork-Client': 'mobile-app'
      },
      signal: AbortSignal.timeout(8_000)
    }), installed);
  };

  const lastConnectedProfile = () => [...profileList.current]
    .sort((a, b) => (b.lastConnectedAt || '').localeCompare(a.lastConnectedAt || ''))[0];

  const handleUpdateAction = () => {
    if (!availableUpdate || !installedApp || updateActionLockRef.current) return;
    const transportAtStart = transport.current;
    const target = active ?? lastConnectedProfile();
    if (!target) return;
    updateActionLockRef.current = true;
    setUpdateNotice('');
    void (async () => {
      try {
        if (updatePhase === 'permission_required') {
          setUpdatePhase('installing');
          const next = await retryInstallAfterPermission(availableUpdate);
          if (next === 'permission_required') {
            setUpdatePhase('permission_required');
            setUpdateNotice('请先在系统设置中开启“允许来自此来源的应用”后再试');
          } else {
            setUpdatePhase('idle');
          }
          return;
        }
        setUpdateProgress(0);
        setUpdatePhase('downloading');
        const fresh = await checkSavedUpdate(target, installedApp);
        if (transport.current !== transportAtStart) return;
        if (fresh.status !== 'available') throw new Error('工作台当前没有可下载的更新，请重新检查');
        setAvailableUpdate(fresh.update);
        if (fresh.update.versionCode !== availableUpdate.versionCode) {
          setUpdatePhase('idle');
          setUpdateNotice('工作台已发布其他版本，请确认后再更新');
          return;
        }
        const outcome = await installAvailableUpdate(fresh.update, installedApp, pct => {
          setUpdateProgress(pct);
        });
        if (outcome === 'permission_required') {
          setUpdatePhase('permission_required');
          setUpdateNotice('请允许 DuolaWork 安装应用，返回后点「继续安装」');
        } else if (outcome === 'downloaded_web') {
          setUpdatePhase('idle');
          setUpdateNotice('已开始下载新版本安装包');
        } else {
          setUpdatePhase('idle');
        }
      } catch (cause) {
        setUpdatePhase('idle');
        setUpdateNotice((cause as Error).message || '更新失败，请重试');
      } finally {
        updateActionLockRef.current = false;
      }
    })();
  };

  const handleDismissUpdate = () => {
    if (!availableUpdate || availableUpdate.mandatory) return;
    setUpdateDismissed(true);
    setUpdatePhase('idle');
    setUpdateNotice('');
    void writePreference(dismissedUpdateKey, String(availableUpdate.versionCode));
  };

  const handleManualUpdateCheck = async () => {
    if (!installedApp || updatePhase === 'checking' || updatePhase === 'downloading') return;
    const target = active ?? lastConnectedProfile();
    if (!target) {
      setUpdateNotice('请先连接一个工作台后再检查更新');
      return;
    }
    setUpdatePhase('checking');
    setUpdateNotice('');
    try {
      const res = await checkSavedUpdate(target, installedApp);
      if (res.status === 'available') {
        setAvailableUpdate(res.update);
        setUpdateDismissed(false);
        setUpdateNotice('');
      } else {
        setAvailableUpdate(null);
        setUpdateNotice(`当前已是最新版本 (v${installedApp.versionName})`);
      }
      setUpdatePhase('idle');
    } catch (cause) {
      setUpdatePhase('idle');
      setUpdateNotice((cause as Error).message || '检查更新失败，请稍后重试');
    }
  };

  const renderUpdateBanner = (variant: 'banner' | 'card') => {
    if (!availableUpdate) return null;
    const sizeLabel = formatApkSize(availableUpdate.sizeBytes);
    const downloading = updatePhase === 'downloading';
    const installing = updatePhase === 'installing';
    const actionLabel = downloading
      ? `下载中 ${updateProgress}%`
      : installing
        ? '正在准备安装…'
        : updatePhase === 'permission_required'
          ? '继续安装'
          : '立即更新';
    return (
      <section
        className={variant === 'banner' ? 'native-update-banner' : 'connect-card connect-update-card'}
        aria-label="应用更新提示"
      >
        <div className="update-banner-head">
          <div className="update-banner-title">
            <strong>发现新版本 v{availableUpdate.versionName}</strong>
            {sizeLabel && <span className="update-banner-size">{sizeLabel}</span>}
          </div>
          <div className="update-banner-actions">
            {!availableUpdate.mandatory && !downloading && !installing && (
              <button type="button" className="update-btn-secondary" onClick={handleDismissUpdate}>
                稍后
              </button>
            )}
            <button
              type="button"
              className="update-btn-primary"
              disabled={downloading || installing}
              onClick={handleUpdateAction}
            >
              {actionLabel}
            </button>
          </div>
        </div>
        {availableUpdate.notes && <p className="update-banner-notes">{availableUpdate.notes}</p>}
        {downloading && (
          <div
            className="update-progress"
            role="progressbar"
            aria-valuenow={updateProgress}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div style={{ width: `${updateProgress}%` }} />
          </div>
        )}
        {updateNotice && <p className="update-banner-notice">{updateNotice}</p>}
      </section>
    );
  };

  const foreground = (isActive: boolean) => {
    if (isActive) window.dispatchEvent(new Event('dw-update-foreground'));
    if (isActive && updatePhaseRef.current === 'permission_required') {
      void canInstallPackages().then(granted => {
        if (granted) setUpdateNotice('安装权限已就绪，点击「继续安装」完成升级');
      });
    }
    const current = transport.current;
    if (!current) return;
    if (!isActive) current.pause();
    else if (!navigator.onLine) setReconnecting(true);
    else void current.resume();
  };

  const handleBack = () => {
    const overlay = [...document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"], [role="menu"]')]
      .reverse()
      .find(item => item.getClientRects().length && getComputedStyle(item).visibility !== 'hidden');
    if (overlay) {
      const close = [...overlay.querySelectorAll<HTMLButtonElement>('button[aria-label]')].find(button =>
        /关闭|close/i.test(button.getAttribute('aria-label') || '')
      );
      if (close) close.click();
      else (document.activeElement ?? overlay).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return;
    }
    const event = new Event('dw-native-back', { cancelable: true });
    if (!window.dispatchEvent(event)) return;
    if (active || login || editor || pasteMode || retry || restoring) {
      returnToProfiles();
      return;
    }
    if (native && Capacitor.getPlatform() === 'android' && window.confirm('退出 DuolaWork？')) {
      void NativeApp.exitApp();
    }
  };

  const actions = useRef({ foreground, handleBack, handleInboundPairingUrl });
  actions.current = { foreground, handleBack, handleInboundPairingUrl };

  useEffect(() => {
    const visibility = () => actions.current.foreground(!document.hidden);
    const goOffline = () => {
      if (!transport.current) return;
      transport.current.pause();
      setReconnecting(true);
    };
    const goOnline = () => actions.current.foreground(true);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    const handles = native
      ? [
          NativeApp.addListener('appStateChange', state => actions.current.foreground(state.isActive)),
          NativeApp.addListener('backButton', () => actions.current.handleBack()),
          NativeApp.addListener('appUrlOpen', data => actions.current.handleInboundPairingUrl(data.url)),
          Browser.addListener('browserFinished', goOnline)
        ]
      : [];
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
      document.removeEventListener('visibilitychange', visibility);
      void Promise.allSettled(handles).then(results =>
        results.forEach(result => {
          if (result.status === 'fulfilled') void result.value.remove();
        })
      );
    };
  }, []);

  if (active) {
    const drawerFooter = (
      <div className="native-drawer-settings">
        <button type="button" className="native-workbench-link" aria-label="切换工作台" onClick={returnToProfiles}>
          <strong>{active.name}</strong><span>切换工作台</span>
        </button>
        {availableUpdate && updateDismissed && !availableUpdate.mandatory ? (
          <button type="button" onClick={() => { setUpdateDismissed(false); setUpdateNotice(''); }}>
            新版本 v{availableUpdate.versionName}
          </button>
        ) : (
          <button type="button" disabled={updatePhase !== 'idle'} onClick={() => void handleManualUpdateCheck()}>检查更新</button>
        )}
        {updateNotice && !availableUpdate && <small role="status">{updateNotice}</small>}
        {installedApp && <small>DuolaWork v{installedApp.versionName}</small>}
      </div>
    );
    return (
      <div className="native-workbench">
        {reader && <nav className="native-workbench-nav"><button type="button" onClick={handleBack}>返回工作台</button></nav>}
        {availableUpdate && (!updateDismissed || availableUpdate.mandatory) && renderUpdateBanner('banner')}
        {reconnecting && (
          <div role="status" className="native-reconnect">
            <span>
              {offlineReason === 'host_offline'
                ? '电脑当前离线或已休眠，唤醒后自动重连'
                : '网络暂时中断，恢复后将自动重连'}
            </span>
            <button type="button" onClick={() => void transport.current?.resume()}>
              立即重试
            </button>
          </div>
        )}
        {error && (
          <div role="alert" className="native-notice">
            {error}
            <button onClick={() => setError('')}>关闭</button>
          </div>
        )}
        <React.Suspense fallback={<div className="native-loading" role="status">正在加载工作台…</div>}>
          <div className="native-content" hidden={Boolean(reader)}>
            <Workbench key={active.address} mobileSidebarFooter={drawerFooter} />
          </div>
          {reader && (
            <div className="native-reader">
              <Reader key={reader.id} target={reader} />
            </div>
          )}
        </React.Suspense>
      </div>
    );
  }

  const nativeScanner = QrScanner.isNativeAvailable();
  const hasSavedProfiles = Boolean(profiles?.length);

  return (
    <main className="connect-screen">
      <header className="connect-brand">
        <img src="/brand/apple-touch-icon.png" alt="" />
        <span>DuolaWork</span>
      </header>

      {restoring ? (
        <>
          <h1>连接你的 DuolaWork</h1>
          <p role="status" className="connect-feedback">
            正在恢复工作台…
          </p>
        </>
      ) : retry ? (
        <>
          <h1>连接工作台</h1>
          <div className="connect-card">
            <div className="connect-server">
              <strong>{retry.name}</strong>
              <span>{retry.address}</span>
            </div>
            <div className="connect-actions">
              <button
                type="button"
                className="connect-primary"
                disabled={busy}
                onClick={() => void run(current => connect(retry, current))}
              >
                重试连接
              </button>
              <button type="button" onClick={returnToProfiles}>
                切换工作台
              </button>
            </div>
          </div>
        </>
      ) : login ? (
        <>
          <h1>登录工作台</h1>
          <div className="connect-server">
            <strong>{login.name}</strong>
            <span>{login.address}</span>
          </div>
          <div className="connect-segment" role="group" aria-label="登录方式">
            <button
              type="button"
              disabled={busy}
              aria-pressed={method === 'password'}
              onClick={() => {
                setMethod('password');
                setCredential('');
                setShowPassword(false);
                setError('');
              }}
            >
              密码登录
            </button>
            <button
              type="button"
              disabled={busy}
              aria-pressed={method === 'code'}
              onClick={() => {
                setMethod('code');
                setCredential('');
                setError('');
              }}
            >
              登录码
            </button>
          </div>
          <form
            className="connect-form"
            onSubmit={event => {
              event.preventDefault();
              void run(async current => {
                const { deviceName } = await SecureSession.getDeviceInfo().catch(() => {
                  throw new Error('暂时无法读取此设备的信息，请重试。');
                });
                if (!current()) return;
                const endpoint = login.lanAddress ? (await resolveBestEndpoint(login)).endpoint : login.address;
                const token = await signIn(endpoint, method, credential, deviceName);
                if (current()) await attach(login, token, current, true, endpoint);
              });
            }}
          >
            {method === 'code' ? (
              <>
                <label>
                  登录码
                  <input
                    value={credential}
                    onChange={event => setCredential(normalizeLoginCode(event.target.value))}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    placeholder="6 位数字登录码"
                    aria-describedby="mobile-code-help"
                    required
                  />
                </label>
                <p id="mobile-code-help" className="connect-hint">
                  在电脑端点击左侧「连接手机」查看二维码或 6 位登录码。
                </p>
              </>
            ) : (
              <div className="connect-password">
                <label>
                  密码
                  <input
                    value={credential}
                    onChange={event => setCredential(event.target.value)}
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                  />
                </label>
                <button type="button" onClick={() => setShowPassword(!showPassword)}>
                  {showPassword ? '隐藏密码' : '显示密码'}
                </button>
              </div>
            )}
            <button className="connect-primary connect-full" disabled={busy || !credential.trim()}>
              登录
            </button>
            <div className="connect-actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (nativeScanner) {
                    triggerQrScan();
                  } else {
                    setLogin(undefined);
                    setPasteMode(true);
                    setPasteInput('');
                    setError('');
                  }
                }}
              >
                {nativeScanner ? '重新扫码' : '粘贴配对链接'}
              </button>
              <button type="button" onClick={() => returnToProfiles()}>
                切换工作台
              </button>
            </div>
          </form>
        </>
      ) : editor?.mode === 'edit' ? (
        <>
          <h1>编辑工作台</h1>
          <form
            className="connect-form"
            onSubmit={event => {
              event.preventDefault();
              void run(async current => {
                const address = normalizeWorkbenchAddress(editor.address);
                const existing = profileList.current.find(item => item.address === address);
                if (existing && existing.id !== editor.id) {
                  throw new Error('这个网址的工作台已存在，请直接连接。');
                }
                const prior = profileList.current.find(item => item.id === editor.id);
                if (prior && prior.address !== address) await clearSession(prior);
                const next: WorkbenchProfile = {
                  id: editor.id,
                  address,
                  ...(prior?.address === address && prior.lanAddress ? { lanAddress: prior.lanAddress } : {}),
                  name: editor.name.trim() || new URL(address).host,
                  lastConnectedAt: prior?.address === address ? prior.lastConnectedAt : undefined
                };
                await storage(() =>
                  saveProfiles(profileList.current.map(item => (item.id === editor.id ? next : item)))
                );
                if (!current()) return;
                setEditor(null);
                await connect(next, current);
              });
            }}
          >
            <label>
              工作台名称
              <input
                value={editor.name}
                onChange={event => setEditor({ ...editor, name: event.target.value })}
                maxLength={70}
                placeholder="我的工作台"
              />
            </label>
            <label>
              工作台网址
              <input
                value={editor.address}
                onChange={event => setEditor({ ...editor, address: event.target.value })}
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="url"
                placeholder="work.example.com"
                required
              />
            </label>
            <div className="connect-actions">
              <button type="button" onClick={() => returnToProfiles()}>
                取消
              </button>
              <button className="connect-primary" disabled={busy}>
                保存并连接
              </button>
            </div>
            <button
              type="button"
              className="connect-remove"
              disabled={busy}
              onClick={() =>
                void run(async current => {
                  const prior = profileList.current.find(item => item.id === editor.id);
                  if (prior) await clearSession(prior);
                  await storage(() => saveProfiles(profileList.current.filter(item => item.id !== editor.id)));
                  if (current()) returnToProfiles();
                })
              }
            >
              移除工作台
            </button>
          </form>
        </>
      ) : hasSavedProfiles ? (
        <>
          <h1>我的工作台</h1>
          {availableUpdate && renderUpdateBanner('card')}
          <ul className="connect-list">
            {profiles!.map(profile => (
              <li key={profile.id}>
                <div className="connect-server">
                  <strong>{profile.name}</strong>
                  <small>{isPrivateWorkbenchHost(new URL(profile.address).hostname)
                    ? '局域网工作台' : profile.lanAddress ? '支持局域网直连' : '外网工作台'}</small>
                </div>
                <div className="connect-list-actions">
                  <button
                    type="button"
                    aria-label={`编辑 ${profile.name}`}
                    disabled={busy}
                    onClick={() => {
                      resetOverlayStates();
                      setError('');
                      setEditor({ mode: 'edit', id: profile.id, name: profile.name, address: profile.address });
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    aria-label={`连接 ${profile.name}`}
                    className="connect-primary"
                    disabled={busy}
                    onClick={() => void run(current => connect(profile, current))}
                  >
                    连接
                  </button>
                </div>
              </li>
            ))}
          </ul>

          <div className="connect-stack">
            {nativeScanner ? (
              <button type="button" className="connect-primary connect-full" disabled={busy} onClick={triggerQrScan}>
                扫一扫添加工作台
              </button>
            ) : (
              <button
                type="button"
                className="connect-primary connect-full"
                disabled={busy}
                onClick={() => {
                  setEditor(null);
                  setPasteMode(prev => !prev);
                  setError('');
                }}
              >
                粘贴配对链接
              </button>
            )}

            <div className="connect-secondary-row">
              {nativeScanner && (
                <button type="button" disabled={busy} onClick={triggerPhotoScan}>
                  从相册选二维码
                </button>
              )}
              {nativeScanner && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditor(null);
                    setPasteMode(prev => !prev);
                    setError('');
                  }}
                >
                  粘贴配对链接
                </button>
              )}
              <button
                type="button"
                className="connect-text-link"
                disabled={busy}
                onClick={() => {
                  setPasteMode(false);
                  setError('');
                  setEditor(prev => (prev?.mode === 'manual' ? null : { mode: 'manual', id: '', name: '', address: '' }));
                }}
              >
                手动输入网址连接
              </button>
            </div>
          </div>

          {pasteMode && (
            <form
              className="connect-form"
              onSubmit={event => {
                event.preventDefault();
                void run(current => connectFromInput(pasteInput, current));
              }}
            >
              <label>
                配对链接
                <input
                  value={pasteInput}
                  onChange={event => setPasteInput(event.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  placeholder="duolawork://connect?server=..."
                  required
                />
              </label>
              <div className="connect-actions">
                <button type="button" onClick={() => setPasteMode(false)}>
                  取消
                </button>
                <button className="connect-primary" disabled={busy || !pasteInput.trim()}>
                  继续
                </button>
              </div>
            </form>
          )}

          {editor?.mode === 'manual' && (
            <form
              className="connect-form"
              onSubmit={event => {
                event.preventDefault();
                void run(current => connectFromInput(editor.address, current));
              }}
            >
              <label>
                工作台网址
                <input
                  value={editor.address}
                  onChange={event => setEditor({ ...editor, address: event.target.value })}
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoComplete="url"
                  placeholder="work.example.com"
                  required
                />
              </label>
              <div className="connect-actions">
                <button type="button" onClick={() => setEditor(null)}>
                  取消
                </button>
                <button className="connect-primary" disabled={busy || !editor.address.trim()}>
                  继续
                </button>
              </div>
            </form>
          )}
          <footer className="connect-version-footer">
            <span>DuolaWork v{installedApp?.versionName ?? '3.1.2'}</span>
            <button
              type="button"
              className="connect-text-link"
              disabled={busy || updatePhase === 'checking' || updatePhase === 'downloading'}
              onClick={() => void handleManualUpdateCheck()}
            >
              {updatePhase === 'checking' ? '检查中…' : '检查更新'}
            </button>
          </footer>
          {updateNotice && !availableUpdate && (
            <p role="status" className="connect-feedback">
              {updateNotice}
            </p>
          )}
        </>
      ) : (
        <section className="connect-hero">
          <h1>连接你的 DuolaWork</h1>
          <p className="connect-subtitle">在电脑端点击左侧「连接手机」，扫一下即可登录</p>

          <div className="connect-hero-card">
            {nativeScanner ? (
              <>
                <button type="button" className="connect-primary connect-full" disabled={busy} onClick={triggerQrScan}>
                  扫一扫登录
                </button>
                <div className="connect-hero-helpers">
                  <button type="button" disabled={busy} onClick={triggerPhotoScan}>
                    从相册选二维码
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setEditor(null);
                      setPasteMode(prev => !prev);
                      setError('');
                    }}
                  >
                    粘贴配对链接
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                className="connect-primary connect-full"
                disabled={busy}
                onClick={() => {
                  setEditor(null);
                  setPasteMode(prev => !prev);
                  setError('');
                }}
              >
                粘贴配对链接
              </button>
            )}

            {pasteMode && (
              <form
                className="connect-inline-form"
                onSubmit={event => {
                  event.preventDefault();
                  void run(current => connectFromInput(pasteInput, current));
                }}
              >
                <label>
                  配对链接
                  <input
                    value={pasteInput}
                    onChange={event => setPasteInput(event.target.value)}
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="duolawork://connect?server=..."
                    required
                  />
                </label>
                <div className="connect-actions">
                  <button type="button" onClick={() => setPasteMode(false)}>
                    取消
                  </button>
                  <button className="connect-primary" disabled={busy || !pasteInput.trim()}>
                    继续
                  </button>
                </div>
              </form>
            )}
          </div>

          <div className="connect-advanced">
            <button
              type="button"
              className="connect-text-link"
              disabled={busy}
              onClick={() => {
                setPasteMode(false);
                setError('');
                setEditor(prev => (prev?.mode === 'manual' ? null : { mode: 'manual', id: '', name: '', address: '' }));
              }}
            >
              手动输入网址连接
            </button>

            {editor?.mode === 'manual' && (
              <form
                className="connect-form"
                onSubmit={event => {
                  event.preventDefault();
                  void run(current => connectFromInput(editor.address, current));
                }}
              >
                <label>
                  工作台网址
                  <input
                    value={editor.address}
                    onChange={event => setEditor({ ...editor, address: event.target.value })}
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    autoComplete="url"
                    placeholder="work.example.com"
                    required
                  />
                </label>
                <div className="connect-actions">
                  <button type="button" onClick={() => setEditor(null)}>
                    取消
                  </button>
                  <button className="connect-primary" disabled={busy || !editor.address.trim()}>
                    继续
                  </button>
                </div>
              </form>
            )}
          </div>
        </section>
      )}

      {busy && !restoring && (
        <p role="status" className="connect-feedback">
          连接中…
        </p>
      )}
      {error && (
        <p role="alert" className="connect-feedback connect-error">
          {error}
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<MobileShell />);
