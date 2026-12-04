import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App as NativeApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import type { PopoutTarget } from '../../src/web/lib/popout.js';
import { clientRequest, normalizeWorkbenchAddress, pingWorkbench, signIn, type Health, type WorkbenchProfile } from './connection.js';
import { installTransport } from './transport.js';
import '../../src/web/styles.css';
import '../../src/web/styles/reader.css';
import '../../src/web/styles/conversation-controls.css';
import '../../src/web/styles/workbench-tools.css';
import './shell.css';

const Workbench = React.lazy(() => import('../../src/web/App.js').then(module => ({ default: module.App })));
const Reader = React.lazy(() => import('../../src/web/DocumentPopoutView.js').then(module => ({ default: module.DocumentPopoutView })));
const profileKey = 'workbench-profiles-v1';
const native = Capacitor.isNativePlatform();
const initialEditor = { id: '', name: '', address: '' };
type ProfileEditor = typeof initialEditor;
type Login = { profile: WorkbenchProfile; health: Health };

async function readProfiles(): Promise<WorkbenchProfile[]> {
  const raw = native ? (await Preferences.get({ key: profileKey })).value : localStorage.getItem(profileKey);
  const items = JSON.parse(raw || '[]') as WorkbenchProfile[];
  return Array.isArray(items) ? items.filter(profile => {
    try { return typeof profile.id === 'string' && typeof profile.name === 'string' &&
      normalizeWorkbenchAddress(profile.address) === profile.address; } catch { return false; }
  }) : [];
}

function storeProfiles(profiles: WorkbenchProfile[]) {
  const value = JSON.stringify(profiles);
  if (native) return Preferences.set({ key: profileKey, value });
  localStorage.setItem(profileKey, value);
  return Promise.resolve();
}

function MobileShell() {
  const [profiles, setProfiles] = useState<WorkbenchProfile[]>();
  const [editor, setEditor] = useState<ProfileEditor | null>(null);
  const [active, setActive] = useState<WorkbenchProfile>();
  const [reader, setReader] = useState<PopoutTarget>();
  const [login, setLogin] = useState<Login>();
  const [method, setMethod] = useState<'password' | 'code'>('password');
  const [credential, setCredential] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [check, setCheck] = useState('');
  const sessionByAddress = useRef(new Map<string, string>());
  const transport = useRef<ReturnType<typeof installTransport> | undefined>(undefined);
  const storageQueue = useRef(Promise.resolve());
  const requestId = useRef(0);

  const updateProfiles = (next: WorkbenchProfile[]) => {
    setProfiles(next);
    storageQueue.current = storageQueue.current.catch(() => {}).then(() => storeProfiles(next)).catch(() => {
      setError('工作台列表暂时无法保存。');
    });
  };

  useEffect(() => {
    void readProfiles().then(setProfiles).catch(() => {
      setProfiles([]);
      setError('无法读取先前保存的工作台。');
    });
    return () => transport.current?.close();
  }, []);

  const returnToProfiles = (message = '') => {
    requestId.current++;
    transport.current?.close();
    transport.current = undefined;
    setActive(undefined);
    setReader(undefined);
    setLogin(undefined);
    setCredential('');
    setEditor(null);
    setBusy(false);
    setCheck('');
    setError(message);
    try { sessionStorage.removeItem('dw2-thread'); } catch { /* Optional browser storage. */ }
  };

  const attach = (profile: WorkbenchProfile, token: string | null) => {
    if (token) sessionByAddress.current.set(profile.address, token);
    let next: ReturnType<typeof installTransport>;
    const isCurrent = () => transport.current === next;
    next = installTransport(profile.address, token, {
      revoked: () => {
        if (!isCurrent()) return;
        sessionByAddress.current.delete(profile.address);
        returnToProfiles('此工作台的登录已失效，请重新连接。');
      },
      disconnected: () => {
        if (isCurrent()) returnToProfiles('连接已中断，请选择工作台重新连接。');
      },
      openReader: setReader,
      closeReader: () => setReader(undefined),
      error: setError
    });
    transport.current = next;
    updateProfiles((profiles ?? []).map(item => item.id === profile.id ? { ...item, lastConnectedAt: new Date().toISOString() } : item));
    setActive(profile);
    setLogin(undefined);
    setCredential('');
    setError('');
  };

  const run = async (job: (current: () => boolean) => Promise<void>) => {
    if (busy) return;
    const id = ++requestId.current;
    const current = () => requestId.current === id;
    setBusy(true);
    setError('');
    try { await job(current); }
    catch (cause) { if (current()) setError((cause as Error).message); }
    finally { if (current()) setBusy(false); }
  };

  const connect = (profile: WorkbenchProfile) => void run(async current => {
    const health = await pingWorkbench(profile.address);
    if (!current()) return;
    if (!health.authRequired) { attach(profile, null); return; }
    const token = sessionByAddress.current.get(profile.address);
    if (token) {
      const session = await clientRequest(profile.address, '/api/v2/auth/status', {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8_000)
      }).then(res => res.json()).catch(() => null);
      if (!current()) return;
      if (session?.authenticated) { attach(profile, token); return; }
      sessionByAddress.current.delete(profile.address);
    }
    setMethod('password');
    setCredential('');
    setLogin({ profile, health });
  });

  const foreground = (isActive: boolean) => {
    const current = transport.current;
    if (!current) return;
    if (!isActive) current.pause();
    else void current.resume().catch(() => {
      if (transport.current === current && navigator.onLine === false) returnToProfiles('连接已中断，请选择工作台重新连接。');
    });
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
    if (active || login || editor) { returnToProfiles(); return; }
    if (native && Capacitor.getPlatform() === 'android' && window.confirm('退出 DuolaWork？')) void NativeApp.exitApp();
  };
  const actions = useRef({ foreground, handleBack });
  actions.current = { foreground, handleBack };

  useEffect(() => {
    const visibility = () => actions.current.foreground(!document.hidden);
    const goOffline = () => { if (transport.current) returnToProfiles('网络已断开，请重新连接工作台。'); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('offline', goOffline);
    const handles = native ? [
      NativeApp.addListener('appStateChange', state => actions.current.foreground(state.isActive)),
      NativeApp.addListener('backButton', () => actions.current.handleBack())
    ] : [];
    return () => {
      window.removeEventListener('offline', goOffline);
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
    {login ? <>
      <div className="connect-server"><strong>{login.profile.name}</strong><span>{login.profile.address}</span></div>
      <div className="connect-segment" role="group" aria-label="登录方式">
        <button type="button" aria-pressed={method === 'password'} onClick={() => { setMethod('password'); setCredential(''); setError(''); }}>管理员密码</button>
        <button type="button" aria-pressed={method === 'code'} onClick={() => { setMethod('code'); setCredential(''); setError(''); }}>一次性登录码</button>
      </div>
      <form className="connect-form" onSubmit={event => {
        event.preventDefault();
        void run(async current => {
          const token = await signIn(login.profile.address, method, credential);
          if (current()) attach(login.profile, token);
        });
      }}>
        <label>{method === 'code' ? '登录码' : '密码'}<input value={credential} onChange={event => setCredential(event.target.value)}
          type={method === 'code' ? 'text' : 'password'} inputMode={method === 'code' ? 'numeric' : 'text'}
          autoComplete={method === 'code' ? 'one-time-code' : 'current-password'} required /></label>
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
            <button type="button" aria-label={`连接 ${profile.name}`} className="connect-primary" disabled={busy} onClick={() => connect(profile)}>连接</button>
          </div>
        </li>)}
      </ul> : profiles && !editor && <p className="connect-empty">添加服务器地址，连接自己的或团队的工作台。</p>}
      {!editor && profiles && <button className="connect-add" type="button" disabled={busy}
        onClick={() => { setEditor(initialEditor); setError(''); setCheck(''); }}>＋ 添加工作台</button>}
      {editor && <form className="connect-form" onSubmit={event => {
        event.preventDefault();
        try {
          const address = normalizeWorkbenchAddress(editor.address);
          const existing = profiles?.find(item => item.address === address);
          const id = editor.id || existing?.id || Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
          if (existing && existing.id !== id) throw new Error('这个地址已经保存，请直接连接。');
          const prior = profiles?.find(item => item.id === id);
          if (prior && prior.address !== address) sessionByAddress.current.delete(prior.address);
          const next = { id, address, name: editor.name.trim() || new URL(address).host, lastConnectedAt: prior?.lastConnectedAt };
          updateProfiles(prior ? (profiles || []).map(item => item.id === id ? next : item) : [...(profiles || []), next]);
          setEditor(null);
          setCheck('');
          setError('');
        } catch (cause) { setError((cause as Error).message); }
      }}>
        <label>工作台名称<input value={editor.name} onChange={event => setEditor({ ...editor, name: event.target.value })} maxLength={70} placeholder="我的工作台" /></label>
        <label>服务器地址<input value={editor.address} onChange={event => { setEditor({ ...editor, address: event.target.value }); setCheck(''); }}
          type="url" autoCapitalize="none" autoCorrect="off" autoComplete="url" required placeholder="https://work.example.com" /></label>
        <div className="connect-actions">
          <button type="button" disabled={busy || !editor.address.trim()} onClick={() => void run(async current => {
            const health = await pingWorkbench(normalizeWorkbenchAddress(editor.address));
            if (current()) setCheck(`连接正常 · v${health.version}`);
          })}>检测连通性</button>
          <button type="button" onClick={() => returnToProfiles()}>取消</button>
          <button className="connect-primary" disabled={busy}>保存</button>
        </div>
        {editor.id && <button type="button" className="connect-remove" onClick={() => {
          sessionByAddress.current.delete(profiles?.find(item => item.id === editor.id)?.address || '');
          updateProfiles((profiles ?? []).filter(item => item.id !== editor.id));
          returnToProfiles();
        }}>移除工作台</button>}
      </form>}
    </>}
    {busy && <p role="status" className="connect-feedback">连接中…</p>}
    {check && <p role="status" className="connect-feedback connect-healthy">{check}</p>}
    {error && <p role="alert" className="connect-feedback connect-error">{error}</p>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<MobileShell />);
