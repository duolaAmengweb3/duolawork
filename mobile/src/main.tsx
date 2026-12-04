import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App as NativeApp } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import type { PopoutTarget } from '../../src/web/lib/popout.js';
import { clientRequest, normalizeLoginCode, normalizeWorkbenchAddress, pingWorkbench, readSessionStatus, signIn, type WorkbenchProfile } from './connection.js';
import { SecureSession } from './secure-session.js';
import { installTransport } from './transport.js';
import '../../src/web/styles.css';
import '../../src/web/styles/reader.css';
import '../../src/web/styles/conversation-controls.css';
import '../../src/web/styles/workbench-tools.css';
import './shell.css';

const Workbench = React.lazy(() => import('../../src/web/App.js').then(module => ({ default: module.App })));
const Reader = React.lazy(() => import('../../src/web/DocumentPopoutView.js').then(module => ({ default: module.DocumentPopoutView })));
const profileKey = 'workbench-profiles-v1';
const lastProfileKey = 'lastActiveProfileId';
const native = Capacitor.isNativePlatform();
const initialEditor = { id: '', name: '', address: '' };
const expired = '此工作台的登录已失效，请重新登录';
type ProfileEditor = typeof initialEditor;
type IsCurrent = () => boolean;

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
  return Array.isArray(items) ? items.filter(profile => {
    try { return typeof profile.id === 'string' && typeof profile.name === 'string' &&
      normalizeWorkbenchAddress(profile.address) === profile.address; } catch { return false; }
  }) : [];
}

function MobileShell() {
  const [profiles, setProfiles] = useState<WorkbenchProfile[]>();
  const profileList = useRef<WorkbenchProfile[]>([]);
  const [editor, setEditor] = useState<ProfileEditor | null>(null);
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
  const [error, setError] = useState('');
  const [check, setCheck] = useState('');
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
  const clearSession = (profile: WorkbenchProfile) => storage(async () => {
    // Clear auto-resume even if the native store reports an error removing its entry.
    try { await SecureSession.removeToken(profile); }
    finally {
      if (await readPreference(lastProfileKey) === profile.id) await writePreference(lastProfileKey, null);
    }
  });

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
    setEditor(null);
    setBusy(false);
    setRestoring(false);
    setReconnecting(false);
    setCheck('');
    setError('');
    try { sessionStorage.removeItem('dw2-thread'); } catch { /* Optional browser storage. */ }
  };

  const run = async (job: (current: IsCurrent) => Promise<void>, keepMessage = false) => {
    if (running.current) return;
    running.current = true;
    const id = ++requestId.current;
    const current = () => requestId.current === id;
    setBusy(true);
    if (!keepMessage) setError('');
    try { await job(current); }
    catch (cause) { if (current()) setError((cause as Error).message); }
    finally {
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
    setLogin(profile);
    setError(message);
  };

  const attach = async (profile: WorkbenchProfile, token: string | null, current: IsCurrent, saveToken = false) => {
    await storage(async () => {
      if (!current()) return;
      if (saveToken && token) {
        try { await SecureSession.setToken(profile, token); }
        catch {
          // Revoke the newly issued session if the device could not store it.
          await clientRequest(profile.address, '/api/v2/auth/logout', {
            method: 'POST', headers: { Authorization: 'Bearer ' + token, 'X-DuolaWork-Client': 'mobile-app' },
            signal: AbortSignal.timeout(4_000)
          }).catch(() => {});
          throw new Error('暂时无法安全保存登录，请重试。');
        }
      }
      await saveProfiles(profileList.current.map(item => item.id === profile.id
        ? { ...item, lastConnectedAt: new Date().toISOString() } : item));
      await writePreference(lastProfileKey, profile.id);
    });
    if (!current()) return;
    let next: ReturnType<typeof installTransport>;
    const isCurrent = () => transport.current === next;
    next = installTransport(profile.address, token, {
      ended: reason => {
        if (!isCurrent()) return;
        returnToProfiles();
        showLogin(profile, reason === 'revoked' ? expired : '');
        void run(async () => {
          try { await clearSession(profile); }
          catch { throw new Error('暂时无法清除设备上的登录记录，请重新登录。'); }
        }, true);
      },
      connectionChanged: online => {
        if (isCurrent()) setReconnecting(!online);
      },
      openReader: setReader,
      closeReader: () => setReader(undefined),
      error: setError
    });
    transport.current = next;
    setActive(profile);
    setLogin(undefined);
    setCredential('');
    setShowPassword(false);
    setRetry(undefined);
    setError('');
  };

  const connect = async (profile: WorkbenchProfile, current: IsCurrent) => {
    try {
      const health = await pingWorkbench(profile.address);
      if (!current()) return;
      if (!health.authRequired) { await attach(profile, null, current); return; }
      const token = await storage(() => SecureSession.getToken(profile)).catch(() => {
        throw new Error('暂时无法读取此设备的安全登录记录，请重试。');
      });
      if (!current()) return;
      if (!token) { showLogin(profile); return; }
      const response = await clientRequest(profile.address, '/api/v2/auth/status', {
        headers: { Authorization: 'Bearer ' + token, 'X-DuolaWork-Client': 'mobile-app' },
        signal: AbortSignal.timeout(8_000)
      }).catch(() => { throw new Error('暂时无法验证工作台的登录状态，请重试。'); });
      const authenticated = await readSessionStatus(response);
      if (!current()) return;
      if (authenticated) await attach(profile, token, current);
      else {
        await clearSession(profile);
        if (current()) showLogin(profile, expired);
      }
    } catch (cause) {
      if (current()) setRetry(profile);
      throw cause;
    }
  };

  useEffect(() => {
    void run(async current => {
      try {
        const [saved, last] = await Promise.all([readProfiles(), readPreference(lastProfileKey)]);
        if (!current()) return;
        showProfiles(saved);
        const profile = saved.find(item => item.id === last);
        if (profile) await connect(profile, current);
      } catch (cause) {
        if (!profileList.current.length && current()) {
          showProfiles([]);
          throw new Error('无法读取先前保存的工作台。');
        }
        throw cause;
      } finally {
        if (current()) setRestoring(false);
      }
    });
    return () => transport.current?.close();
  }, []);

  const foreground = (isActive: boolean) => {
    const current = transport.current;
    if (!current) return;
    if (!isActive) current.pause();
    else if (!navigator.onLine) setReconnecting(true);
    else void current.resume();
  };
  const handleBack = () => {
    // Radix menus honor Escape. Non-Radix overlays expose a visible close action.
    const overlay = [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"]')]
      .reverse().find(item => item.getClientRects().length && getComputedStyle(item).visibility !== 'hidden');
    if (overlay) {
      const close = [...overlay.querySelectorAll<HTMLButtonElement>('button[aria-label]')]
        .find(button => /关闭|close/i.test(button.getAttribute('aria-label') || ''));
      if (close) close.click();
      else (document.activeElement ?? overlay).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return;
    }
    const event = new Event('dw-native-back', { cancelable: true });
    if (!window.dispatchEvent(event)) return;
    if (active || login || editor || retry || restoring) { returnToProfiles(); return; }
    if (native && Capacitor.getPlatform() === 'android' && window.confirm('退出 DuolaWork？')) void NativeApp.exitApp();
  };
  const actions = useRef({ foreground, handleBack });
  actions.current = { foreground, handleBack };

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
    const handles = native ? [
      NativeApp.addListener('appStateChange', state => actions.current.foreground(state.isActive)),
      NativeApp.addListener('backButton', () => actions.current.handleBack()),
      Browser.addListener('browserFinished', goOnline)
    ] : [];
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
      document.removeEventListener('visibilitychange', visibility);
      void Promise.allSettled(handles).then(results => results.forEach(result => {
        if (result.status === 'fulfilled') void result.value.remove();
      }));
    };
  }, []);

  if (active) return <div className="native-workbench">
    <nav className="native-workbench-nav">
      <button type="button" onClick={reader ? handleBack : () => returnToProfiles()}>
        {reader ? '返回工作台' : '切换工作台'}
      </button>
      <span title={active.name}>{active.name}</span>
    </nav>
    {reconnecting && <div role="status" className="native-reconnect">
      <span>网络暂时中断，恢复后将自动重连</span>
      <button type="button" onClick={() => void transport.current?.resume()}>立即重试</button>
    </div>}
    {error && <div role="alert" className="native-notice">{error}<button onClick={() => setError('')}>关闭</button></div>}
    <React.Suspense fallback={<div className="native-loading" role="status">正在加载工作台…</div>}>
      <div className="native-content" hidden={Boolean(reader)}><Workbench key={active.address} /></div>
      {reader && <div className="native-reader"><Reader key={reader.id} target={reader} /></div>}
    </React.Suspense>
  </div>;

  return <main className="connect-screen">
    <header className="connect-brand">
      <img src="/brand/apple-touch-icon.png" alt="" />
      <span>DuolaWork</span>
    </header>
    <h1>{login ? '登录工作台' : '连接工作台'}</h1>
    {restoring ? <p role="status" className="connect-feedback">正在恢复工作台…</p> : retry ? <>
      <div className="connect-server"><strong>{retry.name}</strong><span>{retry.address}</span></div>
      <div className="connect-actions">
        <button type="button" className="connect-primary" disabled={busy} onClick={() => void run(current => connect(retry, current))}>重试连接</button>
        <button type="button" onClick={returnToProfiles}>切换工作台</button>
      </div>
    </> : login ? <>
      <div className="connect-server"><strong>{login.name}</strong><span>{login.address}</span></div>
      <div className="connect-segment" role="group" aria-label="登录方式">
        <button type="button" disabled={busy} aria-pressed={method === 'password'} onClick={() => { setMethod('password'); setCredential(''); setShowPassword(false); setError(''); }}>管理员密码</button>
        <button type="button" disabled={busy} aria-pressed={method === 'code'} onClick={() => { setMethod('code'); setCredential(''); setError(''); }}>一次性登录码</button>
      </div>
      <form className="connect-form" onSubmit={event => {
        event.preventDefault();
        void run(async current => {
          const { deviceName } = await SecureSession.getDeviceInfo().catch(() => {
            throw new Error('暂时无法读取此设备的信息，请重试。');
          });
          if (!current()) return;
          const token = await signIn(login.address, method, credential, deviceName);
          if (current()) await attach(login, token, current, true);
        });
      }}>
        {method === 'code' ? <>
          <label>登录码<input value={credential} onChange={event => setCredential(normalizeLoginCode(event.target.value))}
            inputMode="numeric" autoComplete="one-time-code" aria-describedby="mobile-code-help" required /></label>
          <p id="mobile-code-help" className="connect-hint">在已登录设备的「成员与用量 → 手机登录码」生成。</p>
        </> : <div className="connect-password">
          <label>密码<input value={credential} onChange={event => setCredential(event.target.value)}
            type={showPassword ? 'text' : 'password'} autoComplete="current-password" required /></label>
          <button type="button" onClick={() => setShowPassword(!showPassword)}>{showPassword ? '隐藏密码' : '显示密码'}</button>
        </div>}
        <div className="connect-actions">
          <button type="button" onClick={() => returnToProfiles()}>返回</button>
          <button className="connect-primary" disabled={busy || !credential.trim()}>登录</button>
        </div>
      </form>
    </> : <>
      {profiles?.length ? <ul className="connect-list">
        {profiles.map(profile => <li key={profile.id}>
          <div className="connect-server">
            <strong>{profile.name}</strong><span>{profile.address}</span>
            {profile.lastConnectedAt && <small>上次连接 {new Date(profile.lastConnectedAt).toLocaleString()}</small>}
          </div>
          <div className="connect-list-actions">
            <button type="button" aria-label={`编辑 ${profile.name}`} disabled={busy} onClick={() => { setEditor(profile); setCheck(''); setError(''); }}>编辑</button>
            <button type="button" aria-label={`连接 ${profile.name}`} className="connect-primary" disabled={busy} onClick={() => void run(current => connect(profile, current))}>连接</button>
          </div>
        </li>)}
      </ul> : profiles && !editor && <p className="connect-empty">添加服务器地址，连接自己的或团队的工作台。</p>}
      {!editor && profiles && <button className="connect-add" type="button" disabled={busy}
        onClick={() => { setEditor(initialEditor); setError(''); setCheck(''); }}>＋ 添加工作台</button>}
      {editor && <form className="connect-form" onSubmit={event => {
        event.preventDefault();
        void run(async current => {
          const address = normalizeWorkbenchAddress(editor.address);
          const existing = profileList.current.find(item => item.address === address);
          const id = editor.id || existing?.id || Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
          if (existing && existing.id !== id) throw new Error('这个地址已经保存，请直接连接。');
          const prior = profileList.current.find(item => item.id === id);
          if (prior && prior.address !== address) await clearSession(prior);
          const next = { id, address, name: editor.name.trim() || new URL(address).host,
            lastConnectedAt: prior?.address === address ? prior.lastConnectedAt : undefined };
          await storage(() => saveProfiles(prior ? profileList.current.map(item => item.id === id ? next : item) : [...profileList.current, next]));
          if (!current()) return;
          setEditor(null);
          setCheck('');
          await connect(next, current);
        });
      }}>
        <label>工作台名称<input value={editor.name} onChange={event => setEditor({ ...editor, name: event.target.value })} maxLength={70} placeholder="我的工作台" /></label>
        <label>服务器地址<input value={editor.address} onChange={event => { setEditor({ ...editor, address: event.target.value }); setCheck(''); }}
          inputMode="url" autoCapitalize="none" autoCorrect="off" autoComplete="url" required placeholder="https://work.example.com" /></label>
        <div className="connect-actions">
          <button type="button" disabled={busy || !editor.address.trim()} onClick={() => void run(async current => {
            const health = await pingWorkbench(normalizeWorkbenchAddress(editor.address));
            if (current()) setCheck(`连接正常 · v${health.version}`);
          })}>检测连通性</button>
          <button type="button" onClick={() => returnToProfiles()}>取消</button>
          <button className="connect-primary" disabled={busy}>保存并连接</button>
        </div>
        {editor.id && <button type="button" className="connect-remove" disabled={busy} onClick={() => void run(async current => {
          const prior = profileList.current.find(item => item.id === editor.id);
          if (prior) await clearSession(prior);
          await storage(() => saveProfiles(profileList.current.filter(item => item.id !== editor.id)));
          if (current()) returnToProfiles();
        })}>移除工作台</button>}
      </form>}
    </>}
    {busy && !restoring && <p role="status" className="connect-feedback">连接中…</p>}
    {check && <p role="status" className="connect-feedback connect-healthy">{check}</p>}
    {error && <p role="alert" className="connect-feedback connect-error">{error}</p>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<MobileShell />);
