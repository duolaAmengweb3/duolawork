import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App as NativeApp } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Globe,
  Image as ImageIcon,
  Laptop,
  Link2,
  Pencil,
  QrCode,
  RefreshCw,
  RotateCcw,
  ScanLine,
  Server,
  ShieldCheck,
  Trash2,
  Wifi
} from 'lucide-react';
import { Badge } from '../../src/web/components/ui/badge.js';
import { Button } from '../../src/web/components/ui/button.js';
import { Card } from '../../src/web/components/ui/card.js';
import { Input } from '../../src/web/components/ui/input.js';
import { Spinner } from '../../src/web/components/ui/spinner.js';
import { MobileSheetProvider } from '../../src/web/lib/mobile-sheet.js';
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
import { VaulMobileSheet } from './ui/drawer.js';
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
import { NativeNotifier } from './native-notifier.js';
import type { WorkbenchNotice } from '../../src/shared/notification-types.js';
import './entry.css';

const Workbench = React.lazy(() => import('../../src/web/App.js').then(module => ({ default: module.App })));
const Reader = React.lazy(() => import('../../src/web/DocumentPopoutView.js').then(module => ({ default: module.DocumentPopoutView })));
const profileKey = 'workbench-profiles-v1';
const lastProfileKey = 'lastActiveProfileId';
const dismissedUpdateKey = 'dismissed-update-version-code-v1';
const notifPromptPref = 'notif-prompt-seen-v1';
const updateCheckInterval = 6 * 60 * 60_000;
const native = Capacitor.isNativePlatform();
const nativeScanner = QrScanner.isNativeAvailable();
const expiredMessage = '此工作台的登录已失效，请重新登录';

type IsCurrent = () => boolean;
type EditorState = { id: string; name: string; address: string };
type ConnectionOption = 'options' | 'paste' | 'manual' | null;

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
  const [connectionOption, setConnectionOption] = useState<ConnectionOption>(null);
  const [connectionInput, setConnectionInput] = useState('');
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

  // Keep Android system bar backgrounds and icon contrast synchronized with `.dark`.
  useEffect(() => {
    const sync = () => {
      void SecureSession.setAppearance(document.documentElement.classList.contains('dark'));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  // Synchronize `--app-height`, `--keyboard-inset`, and `data-keyboard-open` so soft keyboards
  // push the composer and sheets up cleanly without overlapping inputs on Android & iOS.
  useEffect(() => {
    let baselineHeight = Math.round(window.visualViewport?.height ?? window.innerHeight);
    let wasKeyboardOpen = false;
    let scrollRaf = 0;

    const syncViewport = () => {
      const innerH = window.innerHeight;
      const vv = window.visualViewport;
      const vvH = Math.round(vv?.height ?? innerH);
      const clampedH = Math.max(200, Math.min(innerH, vvH));
      if (clampedH > baselineHeight) baselineHeight = clampedH;
      const keyboardInset = Math.max(0, innerH - clampedH);
      const keyboardOpen = baselineHeight - clampedH > 110 || keyboardInset > 80;
      const root = document.documentElement;
      root.style.setProperty('--app-height', `${clampedH}px`);
      root.style.setProperty('--keyboard-inset', `${keyboardInset}px`);
      root.toggleAttribute('data-keyboard-open', keyboardOpen);
      if (keyboardOpen) root.setAttribute('data-keyboard-open', 'true');
      else root.removeAttribute('data-keyboard-open');

      if ((vv?.offsetTop ?? 0) > 0) {
        window.scrollTo(0, 0);
      }

      if (keyboardOpen && !wasKeyboardOpen) {
        const scroller = document.querySelector<HTMLElement>('.messages-scroll');
        if (scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140) {
          cancelAnimationFrame(scrollRaf);
          scrollRaf = requestAnimationFrame(() => {
            scroller.scrollTop = scroller.scrollHeight;
          });
        }
      }
      wasKeyboardOpen = keyboardOpen;
    };

    const handleOrientationChange = () => {
      baselineHeight = Math.round(window.visualViewport?.height ?? window.innerHeight);
      requestAnimationFrame(syncViewport);
    };

    syncViewport();
    const vv = window.visualViewport;
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', handleOrientationChange);
    vv?.addEventListener('resize', syncViewport);
    vv?.addEventListener('scroll', syncViewport);
    return () => {
      cancelAnimationFrame(scrollRaf);
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', handleOrientationChange);
      vv?.removeEventListener('resize', syncViewport);
      vv?.removeEventListener('scroll', syncViewport);
    };
  }, []);

  // Keep Coss UI Tailwind `.dark` class synchronized with system appearance on ConnectScreen.
  useEffect(() => {
    if (active) return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      let storedTheme: string | null = null;
      try {
        storedTheme = localStorage.getItem('dw2-theme');
      } catch {
        /* ignore storage errors */
      }
      const useDark = storedTheme === 'dark' ? true : storedTheme === 'light' ? false : media.matches;
      document.documentElement.classList.toggle('dark', useDark);
      document.documentElement.style.colorScheme = useDark ? 'dark' : 'light';
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [active]);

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
    setConnectionOption(null);
    setConnectionInput('');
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

  const showConnectionOption = (option: ConnectionOption) => {
    setConnectionOption(option);
    setConnectionInput('');
    setError('');
  };

  const renderConnectionControls = (adding: boolean) => (
    <div className="connect-entry flex flex-col gap-2">
      <Button
        type="button"
        size="xl"
        className="connect-primary h-12 w-full rounded-xl text-[15px] font-semibold"
        disabled={busy}
        onClick={nativeScanner ? triggerQrScan : () => showConnectionOption('paste')}
      >
        {nativeScanner ? <ScanLine className="size-4.5" aria-hidden="true" /> : <Link2 className="size-4.5" aria-hidden="true" />}
        <span>{nativeScanner ? (adding ? '扫码添加工作台' : '扫码连接') : '粘贴配对链接'}</span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-9 self-center text-[13px] font-medium text-muted-foreground"
        disabled={busy}
        aria-expanded={connectionOption !== null}
        onClick={() => showConnectionOption('options')}
      >
        其他连接方式
      </Button>
    </div>
  );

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
        className={
          variant === 'banner'
            ? 'native-update-banner flex-none border-b border-border bg-card/95 px-3.5 py-2.5 text-foreground backdrop-blur-sm'
            : 'mb-4 rounded-2xl border border-border bg-card p-3.5 text-card-foreground shadow-xs/5'
        }
        aria-label="应用更新提示"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <ArrowDownToLine className="size-4 shrink-0 text-info-foreground" aria-hidden="true" />
            <strong className="text-[13px] font-semibold">发现新版本 v{availableUpdate.versionName}</strong>
            {sizeLabel && (
              <Badge variant="secondary" size="sm">
                {sizeLabel}
              </Badge>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {!availableUpdate.mandatory && !downloading && !installing && (
              <Button type="button" variant="outline" size="xs" onClick={handleDismissUpdate}>
                稍后
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              disabled={downloading || installing}
              onClick={handleUpdateAction}
            >
              {actionLabel}
            </Button>
          </div>
        </div>
        {availableUpdate.notes && (
          <p className="mt-1.5 mb-0 line-clamp-2 text-[12px] leading-relaxed text-muted-foreground">
            {availableUpdate.notes}
          </p>
        )}
        {downloading && (
          <div
            className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-valuenow={updateProgress}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="h-full bg-primary transition-[width] duration-150" style={{ width: `${updateProgress}%` }} />
          </div>
        )}
        {updateNotice && <p className="mt-1.5 mb-0 text-[12px] text-destructive-foreground">{updateNotice}</p>}
      </section>
    );
  };

  const appActiveRef = useRef(true);

  useEffect(() => {
    if (!NativeNotifier.isNativeAvailable()) return;
    (window as unknown as { duolaworkMobileNotifier?: typeof NativeNotifier }).duolaworkMobileNotifier = NativeNotifier;
    const shownIds = new Set<string>();
    const dispatchNotice = (notice: WorkbenchNotice | undefined) => {
      if (!notice?.id || !notice?.title) return;
      if (Date.now() - notice.createdAt > 120_000) return;
      if (shownIds.has(notice.id)) return;
      const isTest = notice.id.startsWith('device:test:');
      const activeThread = document.documentElement.dataset.dwActiveThread || '';
      if (!isTest && appActiveRef.current && notice.threadId && notice.threadId === activeThread) {
        return;
      }
      shownIds.add(notice.id);
      if (shownIds.size > 300) {
        const oldest = shownIds.values().next().value;
        if (oldest) shownIds.delete(oldest);
      }
      void NativeNotifier.notify({
        id: notice.id,
        kind: notice.kind ?? 'completion',
        sound: notice.sound ?? 'soft',
        title: notice.title,
        body: notice.body,
        threadId: notice.threadId,
        cardId: notice.cardId
      });
    };
    const onAlert = (event: Event) => dispatchNotice((event as CustomEvent<WorkbenchNotice>).detail);
    window.addEventListener('dw-device-alert', onAlert);
    window.addEventListener('dw-notice', onAlert);
    const openTap = (tap: { threadId?: string; cardId?: string } | null | undefined) => {
      if (!tap?.threadId) return;
      window.dispatchEvent(new CustomEvent('dw-open-thread', { detail: tap }));
    };
    const tapHandle = NativeNotifier.addTapListener(tap => openTap(tap));
    return () => {
      window.removeEventListener('dw-device-alert', onAlert);
      window.removeEventListener('dw-notice', onAlert);
      if (tapHandle) void tapHandle.then(h => void h.remove());
    };
  }, []);

  useEffect(() => {
    if (!active || !NativeNotifier.isNativeAvailable()) return;
    void (async () => {
      const tap = await NativeNotifier.takePendingTap();
      if (tap?.threadId) {
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('dw-open-thread', { detail: tap }));
        }, 250);
      }
      const alreadyGranted = await NativeNotifier.getPermissionStatus();
      if (!alreadyGranted) {
        const prompted = await readPreference(notifPromptPref);
        if (!prompted) {
          await writePreference(notifPromptPref, '1');
          await NativeNotifier.requestPermission();
        }
      }
    })();
  }, [active]);

  const foreground = (isActive: boolean) => {
    appActiveRef.current = isActive;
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
    if (reader) {
      setReader(undefined);
      return;
    }
    const event = new Event('dw-native-back', { cancelable: true });
    if (!window.dispatchEvent(event)) return;
    if (connectionOption && !active && !login && !editor && !retry) {
      showConnectionOption(null);
      return;
    }
    if (login || editor || retry) {
      returnToProfiles();
      return;
    }
    if (native && Capacitor.getPlatform() === 'android') {
      void NativeApp.minimizeApp();
    }
  };

  useEffect(() => {
    document.documentElement.dataset.dwUpdateAvailable = availableUpdate ? 'true' : 'false';
    window.dispatchEvent(new Event('dw-update-state'));
  }, [availableUpdate]);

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
      <div className="native-drawer-settings flex flex-col gap-2.5 pt-1">
        <button
          type="button"
          className="native-workbench-link flex w-full items-center justify-between gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left shadow-2xs transition-colors hover:bg-accent active:bg-accent"
          aria-label="切换工作台"
          onClick={returnToProfiles}
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
              <Laptop className="size-3.5" aria-hidden="true" />
            </span>
            <span className="min-w-0">
              <strong className="block truncate text-[13px] font-semibold text-foreground">{active.name}</strong>
              <small className="block truncate text-[11px] font-normal text-muted-foreground">
                {reconnecting ? '连接已暂停' : '已安全连接'}
              </small>
            </span>
          </span>
          <span className="shrink-0 text-[11.5px] font-medium text-muted-foreground">切换工作台</span>
        </button>

        <div className="flex items-center justify-between gap-2 px-1 text-[11.5px] text-muted-foreground">
          <span>DuolaWork v{installedApp?.versionName ?? '3.2.1'}</span>
          {availableUpdate && updateDismissed && !availableUpdate.mandatory ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-full bg-info/10 px-2.5 py-1 text-[11.5px] font-medium text-info-foreground"
              onClick={() => { setUpdateDismissed(false); setUpdateNotice(''); }}
            >
              <ArrowDownToLine className="size-3" aria-hidden="true" />
              <span>新版本 v{availableUpdate.versionName}</span>
            </button>
          ) : (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
              disabled={updatePhase !== 'idle'}
              onClick={() => void handleManualUpdateCheck()}
            >
              <RefreshCw className={updatePhase === 'checking' ? 'size-3 animate-spin' : 'size-3'} aria-hidden="true" />
              <span>{updatePhase === 'checking' ? '检查中…' : '检查更新'}</span>
            </button>
          )}
        </div>
        {updateNotice && !availableUpdate && (
          <small role="status" className="px-1 text-[11.5px] text-muted-foreground">{updateNotice}</small>
        )}
      </div>
    );

    return (
      <MobileSheetProvider component={VaulMobileSheet}>
        <div className="native-workbench">
          {reader && (
            <nav className="native-workbench-nav flex h-12 flex-none items-center gap-2 border-b border-border bg-background/95 px-3 text-foreground backdrop-blur-md">
              <Button type="button" variant="ghost" size="sm" onClick={handleBack} className="gap-1.5 px-2 text-[13.5px]">
                <ArrowLeft className="size-4" aria-hidden="true" />
                <span>返回工作台</span>
              </Button>
            </nav>
          )}
          {availableUpdate && (!updateDismissed || availableUpdate.mandatory) && renderUpdateBanner('banner')}
          {reconnecting && (
            <div
              role="status"
              className="native-reconnect flex flex-none items-center justify-between gap-2 border-b border-warning/25 bg-warning/10 px-3.5 py-1.5 text-[12px] text-warning-foreground"
            >
              <span className="min-w-0 truncate font-medium">
                {offlineReason === 'host_offline'
                  ? '电脑当前离线或已休眠，唤醒后自动重连'
                  : '网络暂时中断，恢复后将自动重连'}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="shrink-0 font-semibold text-warning-foreground hover:bg-warning/15"
                onClick={() => void transport.current?.resume()}
              >
                立即重试
              </Button>
            </div>
          )}
          {error && (
            <div
              role="alert"
              className="native-notice flex flex-none items-center justify-between gap-2 border-b border-destructive/20 bg-destructive/10 px-3.5 py-2 text-[12.5px] text-destructive-foreground"
            >
              <span className="min-w-0 flex-1">{error}</span>
              <Button type="button" variant="ghost" size="xs" onClick={() => setError('')}>
                关闭
              </Button>
            </div>
          )}
          <React.Suspense
            fallback={
              <div className="native-loading flex flex-1 items-center justify-center gap-2 text-[13px] text-muted-foreground" role="status">
                <Spinner className="size-4" />
                <span>正在加载工作台…</span>
              </div>
            }
          >
            <div className="native-content" hidden={Boolean(reader)}>
              <Workbench key={active.address} mobileSidebarFooter={drawerFooter} mobileWorkbenchName={active.name} />
            </div>
            {reader && (
              <div className="native-reader">
                <Reader key={reader.id} target={reader} />
              </div>
            )}
          </React.Suspense>
        </div>
      </MobileSheetProvider>
    );
  }

  const hasSavedProfiles = Boolean(profiles?.length);
  const connectionSheetTitle =
    connectionOption === 'manual'
      ? '手动输入网址'
      : connectionOption === 'paste'
        ? '粘贴配对链接'
        : '其他连接方式';

  return (
    <main className="connect-screen h-full overflow-y-auto overscroll-y-contain bg-[var(--phone-chrome)] text-foreground">
      <div className="mx-auto flex min-h-full w-full max-w-[440px] flex-col px-5 pt-[calc(var(--native-top)+20px)] pb-[calc(var(--keyboard-open-bottom)+24px)]">
        <header className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <img
              src="/brand/apple-touch-icon.png"
              alt=""
              className="size-8 rounded-xl shadow-xs ring-1 ring-black/8 dark:ring-white/10"
            />
            <span className="text-[15px] font-semibold tracking-tight text-foreground">DuolaWork</span>
          </div>
          {installedApp && (
            <Badge variant="outline" size="sm" className="font-mono text-[11px] text-muted-foreground">
              v{installedApp.versionName}
            </Badge>
          )}
        </header>

        {restoring ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 py-12 text-center" role="status">
            <Spinner className="size-5 text-muted-foreground" />
            <p className="m-0 text-[13.5px] text-muted-foreground">正在恢复工作台…</p>
          </div>
        ) : retry ? (
          <section className="flex flex-1 flex-col justify-center py-8">
            <h1 className="m-0 mb-2 text-[26px] font-bold tracking-tight text-foreground">连接工作台</h1>
            <p className="m-0 mb-5 text-[13.5px] text-muted-foreground">暂时无法连接到该工作台，请检查网络或桌面端状态。</p>
            <Card className="p-4">
              <div className="flex items-center gap-3">
                <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                  <Server className="size-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <strong className="block truncate text-[15px] font-semibold text-foreground">{retry.name}</strong>
                  <span className="block truncate text-[12px] text-muted-foreground">{retry.address}</span>
                </div>
              </div>
              <div className="mt-4 flex items-center gap-2">
                <Button
                  type="button"
                  size="lg"
                  className="flex-1 rounded-xl"
                  disabled={busy}
                  onClick={() => void run(current => connect(retry, current))}
                >
                  <RotateCcw className="size-4" aria-hidden="true" />
                  <span>重试连接</span>
                </Button>
                <Button type="button" variant="outline" size="lg" className="rounded-xl" onClick={returnToProfiles}>
                  切换工作台
                </Button>
              </div>
            </Card>
          </section>
        ) : login ? (
          <section className="flex flex-1 flex-col justify-center py-6">
            <h1 className="m-0 mb-3 text-[26px] font-bold tracking-tight text-foreground">登录工作台</h1>
            <div className="mb-4 flex items-center gap-3 rounded-2xl border border-border bg-card px-3.5 py-2.5 shadow-2xs">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
                <Laptop className="size-4.5" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <strong className="block truncate text-[14px] font-semibold text-foreground">{login.name}</strong>
                <span className="block truncate text-[12px] text-muted-foreground">{login.address}</span>
              </div>
            </div>

            <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl bg-muted p-1" role="group" aria-label="登录方式">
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
                className={
                  method === 'password'
                    ? 'inline-flex h-9 items-center justify-center rounded-lg bg-card text-[13.5px] font-semibold text-foreground shadow-xs transition'
                    : 'inline-flex h-9 items-center justify-center rounded-lg text-[13.5px] font-medium text-muted-foreground transition hover:text-foreground'
                }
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
                className={
                  method === 'code'
                    ? 'inline-flex h-9 items-center justify-center rounded-lg bg-card text-[13.5px] font-semibold text-foreground shadow-xs transition'
                    : 'inline-flex h-9 items-center justify-center rounded-lg text-[13.5px] font-medium text-muted-foreground transition hover:text-foreground'
                }
              >
                登录码
              </button>
            </div>

            <Card className="p-4">
              <form
                className="grid gap-4"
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
                  <div className="grid gap-1.5">
                    <label htmlFor="connect-code-input" className="text-[13px] font-medium text-foreground">
                      登录码
                    </label>
                    <Input
                      id="connect-code-input"
                      size="lg"
                      value={credential}
                      onChange={event => setCredential(normalizeLoginCode(event.target.value))}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="6 位数字登录码"
                      aria-describedby="mobile-code-help"
                      className="font-mono tracking-[0.18em]"
                      required
                    />
                    <p id="mobile-code-help" className="m-0 text-[12px] leading-relaxed text-muted-foreground">
                      在电脑端点击左侧「连接手机」查看二维码或 6 位登录码。
                    </p>
                  </div>
                ) : (
                  <div className="grid gap-1.5">
                    <label htmlFor="connect-password-input" className="text-[13px] font-medium text-foreground">
                      密码
                    </label>
                    <div className="relative flex items-center">
                      <Input
                        id="connect-password-input"
                        size="lg"
                        value={credential}
                        onChange={event => setCredential(event.target.value)}
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="current-password"
                        className="[&_input]:pr-10"
                        required
                      />
                      <button
                        type="button"
                        aria-label={showPassword ? '隐藏密码' : '显示密码'}
                        onClick={() => setShowPassword(!showPassword)}
                        className="absolute right-1.5 inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        {showPassword ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
                      </button>
                    </div>
                  </div>
                )}

                <Button type="submit" size="xl" className="h-11 w-full rounded-xl text-[15px] font-semibold" disabled={busy || !credential.trim()}>
                  登录
                </Button>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-9 px-2 text-[13px] text-muted-foreground"
                    disabled={busy}
                    onClick={() => {
                      if (nativeScanner) {
                        triggerQrScan();
                      } else {
                        setLogin(undefined);
                        showConnectionOption('paste');
                      }
                    }}
                  >
                    {nativeScanner ? '重新扫码' : '粘贴配对链接'}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-9 px-2 text-[13px] text-muted-foreground"
                    onClick={() => returnToProfiles()}
                  >
                    切换工作台
                  </Button>
                </div>
              </form>
            </Card>
          </section>
        ) : editor ? (
          <section className="flex flex-1 flex-col justify-center py-6">
            <h1 className="m-0 mb-4 text-[26px] font-bold tracking-tight text-foreground">编辑工作台</h1>
            <Card className="p-4">
              <form
                className="grid gap-4"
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
                <div className="grid gap-1.5">
                  <label htmlFor="edit-workbench-name" className="text-[13px] font-medium text-foreground">
                    工作台名称
                  </label>
                  <Input
                    id="edit-workbench-name"
                    size="lg"
                    value={editor.name}
                    onChange={event => setEditor({ ...editor, name: event.target.value })}
                    maxLength={70}
                    placeholder="我的工作台"
                  />
                </div>
                <div className="grid gap-1.5">
                  <label htmlFor="edit-workbench-address" className="text-[13px] font-medium text-foreground">
                    工作台网址
                  </label>
                  <Input
                    id="edit-workbench-address"
                    size="lg"
                    value={editor.address}
                    onChange={event => setEditor({ ...editor, address: event.target.value })}
                    inputMode="url"
                    autoCapitalize="none"
                    autoCorrect="off"
                    autoComplete="url"
                    placeholder="work.example.com"
                    required
                  />
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <Button type="button" variant="outline" size="lg" className="flex-1 rounded-xl" onClick={() => returnToProfiles()}>
                    取消
                  </Button>
                  <Button type="submit" size="lg" className="flex-1 rounded-xl" disabled={busy}>
                    保存并连接
                  </Button>
                </div>
                <div className="border-t border-border/70 pt-3">
                  <Button
                    type="button"
                    variant="destructive-outline"
                    size="lg"
                    className="w-full rounded-xl"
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
                    <Trash2 className="size-4" aria-hidden="true" />
                    <span>移除工作台</span>
                  </Button>
                </div>
              </form>
            </Card>
          </section>
        ) : hasSavedProfiles ? (
          <section className="flex flex-1 flex-col pt-7">
            <h1 className="m-0 mb-1.5 text-[26px] font-bold tracking-tight text-foreground">我的工作台</h1>
            <p className="m-0 mb-5 text-[13.5px] text-muted-foreground">选择一台已配对的电脑或中继工作台进入。</p>
            {availableUpdate && renderUpdateBanner('card')}

            <ul className="m-0 mb-6 list-none divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card p-0 shadow-xs/5">
              {profiles!.map(profile => {
                const isLan = isPrivateWorkbenchHost(new URL(profile.address).hostname);
                const networkLabel = isLan ? '局域网工作台' : profile.lanAddress ? '支持局域网直连' : '外网工作台';
                return (
                  <li key={profile.id} className="flex items-center justify-between gap-3 px-3.5 py-3">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted text-foreground">
                        {isLan ? <Wifi className="size-4.5" aria-hidden="true" /> : <Laptop className="size-4.5" aria-hidden="true" />}
                      </div>
                      <div className="min-w-0 flex-1">
                        <strong className="block truncate text-[15px] font-semibold text-foreground">{profile.name}</strong>
                        <small className="mt-0.5 block truncate text-[12px] text-muted-foreground">{networkLabel}</small>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`编辑 ${profile.name}`}
                        disabled={busy}
                        onClick={() => {
                          resetOverlayStates();
                          setError('');
                          setEditor({ id: profile.id, name: profile.name, address: profile.address });
                        }}
                      >
                        <Pencil className="size-4" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        aria-label={`连接 ${profile.name}`}
                        className="rounded-lg px-3.5 font-semibold"
                        disabled={busy}
                        onClick={() => void run(current => connect(profile, current))}
                      >
                        连接
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>

            {renderConnectionControls(true)}

            <footer className="mt-auto flex items-center justify-between gap-3 pt-8 text-[12px] text-muted-foreground">
              <span>DuolaWork v{installedApp?.versionName ?? '3.2.1'}</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={busy || updatePhase === 'checking' || updatePhase === 'downloading'}
                onClick={() => void handleManualUpdateCheck()}
              >
                <RefreshCw className={updatePhase === 'checking' ? 'size-3 animate-spin' : 'size-3'} aria-hidden="true" />
                <span>{updatePhase === 'checking' ? '检查中…' : '检查更新'}</span>
              </Button>
            </footer>
            {updateNotice && !availableUpdate && (
              <p role="status" className="mt-2 mb-0 text-[12.5px] text-muted-foreground">
                {updateNotice}
              </p>
            )}
          </section>
        ) : (
          <section className="flex flex-1 flex-col justify-center py-6">
            <Card className="mb-6 p-4">
              <div className="grid gap-3.5">
                <div className="flex items-start gap-3">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-info/10 text-info-foreground">
                    <QrCode className="size-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <strong className="block text-[13.5px] font-semibold text-foreground">扫码即连本地电脑</strong>
                    <p className="mt-0.5 mb-0 text-[12px] leading-relaxed text-muted-foreground">
                      在电脑端侧栏点击「连接手机」，即可配对加密凭证。
                    </p>
                  </div>
                </div>
                <div className="h-px bg-border/60" />
                <div className="flex items-start gap-3">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-success/10 text-success-foreground">
                    <ShieldCheck className="size-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <strong className="block text-[13.5px] font-semibold text-foreground">局域网与外网自动切换</strong>
                    <p className="mt-0.5 mb-0 text-[12px] leading-relaxed text-muted-foreground">
                      同一 Wi-Fi 自动直连低延迟访问，外出自动切回安全中继。
                    </p>
                  </div>
                </div>
              </div>
            </Card>

            <h1 className="m-0 mb-2 text-[28px] font-bold tracking-tight text-foreground">连接工作台</h1>
            <p className="m-0 mb-6 text-[14px] leading-relaxed text-muted-foreground">
              {nativeScanner
                ? '在电脑端点击「连接手机」，扫描显示的二维码。'
                : '在电脑端点击「连接手机」，复制配对链接。'}
            </p>
            {renderConnectionControls(false)}
          </section>
        )}

        {busy && !restoring && (
          <div role="status" className="mt-4 flex items-center gap-2 text-[13px] text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>连接中…</span>
          </div>
        )}
        {error && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2 rounded-xl border border-destructive/20 bg-destructive/8 px-3.5 py-2.5 text-[13px] text-destructive-foreground"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}
      </div>

      <VaulMobileSheet
        open={connectionOption !== null}
        onOpenChange={open => {
          if (!open) showConnectionOption(null);
        }}
        title={connectionSheetTitle}
        closeLabel="关闭"
      >
        {connectionOption === 'paste' || connectionOption === 'manual' ? (
          <form
            className="grid gap-4 py-1"
            onSubmit={event => {
              event.preventDefault();
              void run(current => connectFromInput(connectionInput, current));
            }}
          >
            <div className="grid gap-1.5">
              <label htmlFor="connect-sheet-input" className="text-[13px] font-medium text-foreground">
                {connectionOption === 'manual' ? '工作台网址' : '配对链接'}
              </label>
              <Input
                id="connect-sheet-input"
                size="lg"
                value={connectionInput}
                onChange={event => setConnectionInput(event.target.value)}
                inputMode={connectionOption === 'manual' ? 'url' : 'text'}
                autoCapitalize="none"
                autoCorrect="off"
                placeholder={connectionOption === 'manual' ? 'work.example.com' : '粘贴从电脑复制的配对链接'}
                required
              />
            </div>
            <div className="flex items-center gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="lg"
                className="flex-1 rounded-xl"
                disabled={busy}
                onClick={() => showConnectionOption(nativeScanner ? 'options' : null)}
              >
                取消
              </Button>
              <Button type="submit" size="lg" className="connect-primary flex-1 rounded-xl" disabled={busy || !connectionInput.trim()}>
                继续
              </Button>
            </div>
          </form>
        ) : connectionOption === 'options' ? (
          <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
            {nativeScanner && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={triggerPhotoScan}
                  className="flex w-full items-center gap-3 px-4 py-3.5 text-left text-[15px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                >
                  <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-foreground">
                    <ImageIcon className="size-4" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">从相册选二维码</span>
                  <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => showConnectionOption('paste')}
                  className="flex w-full items-center gap-3 px-4 py-3.5 text-left text-[15px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                >
                  <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-foreground">
                    <Link2 className="size-4" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">粘贴配对链接</span>
                  <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
                </button>
              </>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => showConnectionOption('manual')}
              className="flex w-full items-center gap-3 px-4 py-3.5 text-left text-[15px] font-medium text-foreground transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
            >
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted text-foreground">
                <Globe className="size-4" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">手动输入网址连接</span>
              <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
            </button>
          </div>
        ) : null}
      </VaulMobileSheet>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<MobileShell />);
