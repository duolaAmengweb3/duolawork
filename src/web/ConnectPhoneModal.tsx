import React, { useEffect, useRef, useState } from 'react';
import { Copy, QrCode, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import { useI18n } from './lib/i18n.js';

interface RemoteAccessResponse {
  enabled: boolean;
  lanEnabled: boolean;
  lanUrl: string;
  relayEnabled: boolean;
  relayUrl: string;
  relayConfigured: boolean;
  relayStatusLabel: string;
  relayStatusLabelEn: string;
  hasPassword: boolean;
  activeSessionsCount?: number;
  sessions?: unknown[];
}

interface MagicState {
  code: string;
  expiresAt: string;
  pairUrl: string;
  qr: { fullSize: number; pathData: string } | null;
  originError: string;
}

const jreq = async (url: string, method: string, body?: unknown) => {
  const res = await fetch(url, {
    method,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
  });
  return { ok: res.ok, data: await res.json().catch(() => ({})) };
};

export default function ConnectPhoneModal({
  onClose,
  onManageDevices,
  embedded = false
}: {
  onClose: () => void;
  onManageDevices?: () => void;
  embedded?: boolean;
}): React.JSX.Element {
  const { locale, L } = useI18n();
  const [remote, setRemote] = useState<RemoteAccessResponse | null>(null);
  const [magic, setMagic] = useState<MagicState | null>(null);
  const [now, setNow] = useState(Date.now);
  const [addr, setAddr] = useState(() => {
    try {
      return localStorage.getItem('dw-mobile-pair-origin') || '';
    } catch {
      return '';
    }
  });
  const addrRef = useRef(addr);
  const [form, setForm] = useState({
    open: false,
    on: false,
    url: '',
    tok: '',
    pwd: '',
    err: '',
    busy: false
  });

  const refreshQr = async (server?: string) => {
    const r = await jreq('/api/v2/auth/magic-code', 'POST', {
      deviceName: L('手机端', 'Mobile'),
      ...(server ? { server } : {})
    });
    if (!r.ok) return;
    let nextMagic = r.data as MagicState;
    if (server !== undefined && nextMagic.code) {
      let synced = server;
      while (true) {
        const latest = addrRef.current.trim() || location.origin;
        if (latest === synced) break;
        synced = latest;
        const qrRes = await jreq('/api/v2/auth/magic-qr', 'POST', {
          code: nextMagic.code,
          server: latest
        });
        if (!qrRes.ok) break;
        nextMagic = {
          ...nextMagic,
          pairUrl: qrRes.data.pairUrl || '',
          qr: qrRes.data.qr ?? null,
          originError: qrRes.data.originError || ''
        };
      }
    }
    setMagic(nextMagic);
    setNow(Date.now());
  };

  useEffect(() => {
    void (async () => {
      const r = await jreq('/api/v2/remote-access', 'GET');
      if (r.ok) {
        const d = r.data as RemoteAccessResponse;
        setRemote(d);
        setForm(f => ({ ...f, on: Boolean(d.relayEnabled), url: d.relayUrl || '' }));
        if (d.enabled) {
          await refreshQr();
          return;
        }
      }
      await refreshQr(addrRef.current.trim() || location.origin);
    })();
  }, []);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearInterval(id);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const putRemote = async (payload: Record<string, unknown>, msg?: string) => {
    setForm(f => ({ ...f, busy: true, err: '' }));
    try {
      const r = await jreq('/api/v2/remote-access', 'PUT', payload);
      if (!r.ok) throw new Error(r.data.message || L('保存失败', 'Save failed'));
      setRemote(r.data as RemoteAccessResponse);
      await refreshQr();
      if (msg) toast.success(msg);
      return true;
    } catch (err) {
      setForm(f => ({ ...f, err: (err as Error).message }));
      return false;
    } finally {
      setForm(f => ({ ...f, busy: false }));
    }
  };

  const rem = magic ? Math.max(0, Math.floor((Date.parse(magic.expiresAt) - now) / 1000)) : 0;
  const expired = Boolean(magic && rem === 0);
  const mmss = `${String(Math.floor(rem / 60)).padStart(2, '0')}:${String(rem % 60).padStart(2, '0')}`;
  const count = remote?.activeSessionsCount ?? remote?.sessions?.length ?? 0;

  return (
    <div className={embedded ? 'settings-pairing' : 'cpm-bg'} onClick={embedded ? undefined : onClose}>
      <div role={embedded ? undefined : 'dialog'} aria-modal={embedded ? undefined : true} aria-label={L('连接手机', 'Connect Phone')} className="cpm-dlg" onClick={ev => ev.stopPropagation()}>
        <div className="cpm-hd">
          <div className="cpm-hd-t">
            <QrCode size={16} />
            <span>{L('连接手机', 'Connect Phone')}</span>
          </div>
          {!embedded && <button type="button" onClick={onClose} aria-label={L('关闭', 'Close')} className="cpm-x">
            <X size={14} />
          </button>}
        </div>

        <div className="cpm-bd">
          <div className="cpm-qr-row">
            {magic?.qr && !expired ? (
              <div data-testid="mobile-pair-qr" className="cpm-qr">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox={`0 0 ${magic.qr.fullSize} ${magic.qr.fullSize}`} shapeRendering="crispEdges" role="img" aria-label="QR">
                  <rect width={magic.qr.fullSize} height={magic.qr.fullSize} fill="#fff" />
                  <path d={magic.qr.pathData} fill="#111827" />
                </svg>
              </div>
            ) : (
              <div className="cpm-qr-empty">{expired ? L('二维码已过期', 'QR expired') : L('待配置地址', 'Needs URL')}</div>
            )}

            <div className="cpm-col">
              <div><strong>{L('手机版 DuolaWork → 扫一扫登录', 'Mobile DuolaWork → Scan QR')}</strong></div>
              {magic && (
                <div className="cpm-act">
                  <span className="cpm-pill">{expired ? L('已失效', 'Expired') : L(`剩余有效时间 ${mmss}`, `Valid ${mmss}`)}</span>
                  <button type="button" onClick={() => void refreshQr(remote?.enabled ? undefined : addrRef.current.trim() || location.origin)}>
                    <RefreshCw size={11} />
                    <span>{L('刷新二维码', 'Refresh QR')}</span>
                  </button>
                  {magic.pairUrl && !expired && (
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(magic.pairUrl);
                        toast.success(L('已复制配对链接', 'Copied link'));
                      }}
                    >
                      <Copy size={11} />
                      <span>{L('复制配对链接', 'Copy Pairing Link')}</span>
                    </button>
                  )}
                </div>
              )}
              {magic?.originError && <div className="cpm-err">{magic.originError}</div>}
              {(!remote || !remote.enabled) && (
                <label className="cpm-muted">
                  {L('手机访问网址', 'Workbench URL')}
                  <input
                    placeholder="https://work.example.com"
                    value={addr}
                    onChange={ev => {
                      const next = ev.target.value;
                      addrRef.current = next;
                      setAddr(next);
                      try {
                        if (next.trim()) localStorage.setItem('dw-mobile-pair-origin', next.trim());
                        else localStorage.removeItem('dw-mobile-pair-origin');
                      } catch {}
                      if (magic?.code) {
                        void jreq('/api/v2/auth/magic-qr', 'POST', {
                          code: magic.code,
                          server: next.trim() || location.origin
                        }).then(r => {
                          if (addrRef.current !== next || !r.ok) return;
                          setMagic(prev => (prev ? { ...prev, pairUrl: r.data.pairUrl || '', qr: r.data.qr ?? null, originError: r.data.originError || '' } : prev));
                        });
                      }
                    }}
                  />
                </label>
              )}
              {magic && (
                <div className="cpm-muted">
                  {L('登录码：', 'Code: ')}
                  <strong className="cpm-code">{magic.code}</strong>
                </div>
              )}
            </div>
          </div>

          {remote?.enabled && (
            <div className="cpm-box">
              <div className="cpm-row">
                <div>
                  <strong>{L('局域网直连', 'LAN Direct')}</strong>
                  <span className="cpm-muted"> {remote.lanEnabled ? remote.lanUrl || L('无网卡', 'None') : L('已关', 'Off')}</span>
                </div>
                <button type="button" disabled={form.busy} onClick={() => void putRemote({ lanEnabled: !remote.lanEnabled })}>
                  {remote.lanEnabled ? L('关闭', 'Off') : L('开启', 'On')}
                </button>
              </div>

              <div className="cpm-row cpm-sep">
                <div>
                  <strong>{L('外网中继', 'Relay')}</strong>
                  <span className="cpm-muted"> {locale === 'en' ? remote.relayStatusLabelEn : remote.relayStatusLabel}</span>
                </div>
                <div className="cpm-act">
                  {remote.relayEnabled && remote.relayConfigured && (
                    <button
                      type="button"
                      onClick={() =>
                        void jreq('/api/v2/remote-access/reconnect', 'POST').then(r => {
                          if (r.ok && r.data.status) setRemote(p => (p ? { ...p, ...r.data.status } : p));
                          toast.success(L('正在重连中继', 'Reconnecting'));
                        })
                      }
                    >
                      {L('立即重连', 'Reconnect')}
                    </button>
                  )}
                  <button type="button" onClick={() => setForm(f => ({ ...f, err: '', open: !f.open }))}>
                    {form.open ? L('收起', 'Hide') : L('配置外网', 'Setup')}
                  </button>
                </div>
              </div>

              {form.open && (
                <form
                  className="cpm-form"
                  onSubmit={async ev => {
                    ev.preventDefault();
                    const ok = await putRemote(
                      {
                        relayEnabled: form.on,
                        relayUrl: form.url,
                        ...(form.tok.trim() ? { hostToken: form.tok.trim() } : {}),
                        ...(form.pwd.trim() ? { adminPassword: form.pwd.trim() } : {})
                      },
                      L('已保存', 'Saved')
                    );
                    if (ok) setForm(f => ({ ...f, open: false, tok: '', pwd: '' }));
                  }}
                >
                  <div className="cpm-row">
                    <span>{L('启用外网中继', 'Enable Relay')}</span>
                    <button type="button" onClick={() => setForm(f => ({ ...f, on: !f.on }))}>
                      {form.on ? L('已启用', 'On') : L('点击启用', 'Off')}
                    </button>
                  </div>
                  {(
                    [
                      ['url', L('外网中继域名', 'Relay URL'), 'https://work.example.com', 'text'],
                      ['tok', L('中继密钥', 'Host Token'), remote.relayConfigured ? '••••••••' : '>= 16 chars', 'password'],
                      ['pwd', L('备用远程密码', 'Backup Password'), '>= 8 chars', 'password']
                    ] as const
                  ).map(([k, lbl, ph, tp]) => (
                    <label key={k} className="cpm-muted">
                      {lbl}
                      <input type={tp} placeholder={ph} value={form[k]} onChange={ev => setForm(f => ({ ...f, [k]: ev.target.value }))} />
                    </label>
                  ))}
                  {form.err && <div className="cpm-err">{form.err}</div>}
                  <div className="cpm-act">
                    <button type="button" onClick={() => setForm(f => ({ ...f, open: false }))}>
                      {L('取消', 'Cancel')}
                    </button>
                    <button type="submit" disabled={form.busy}>
                      {form.busy ? L('保存中…', 'Saving…') : L('保存', 'Save')}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          <div className="cpm-box cpm-row">
            <span className="cpm-muted">{L(`已授权设备 (${count})`, `Devices (${count})`)}</span>
            {onManageDevices && (
              <button type="button" onClick={onManageDevices}>
                {L('管理已登录设备', 'Manage Devices')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
