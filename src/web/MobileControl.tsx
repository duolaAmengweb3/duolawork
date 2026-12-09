import { useEffect, useState } from 'react';
import { useI18n } from './lib/i18n.js';
import { notificationSoundFile, type MobileStatus, type MobileTarget, type WorkbenchNotice } from '../shared/notification-types.js';

export default function MobileControl({ open, hidden = false }: { open: (target: MobileTarget) => void; hidden?: boolean }) {
  const { L } = useI18n();
  const [status, setStatus] = useState<MobileStatus>();
  useEffect(() => {
    const mobile = matchMedia('(max-width: 768px)');
    let timer: ReturnType<typeof setTimeout>;
    let current: AbortController | undefined;
    const load = () => {
      if (!mobile.matches) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        current?.abort();
        current = new AbortController();
        void fetch('/api/v2/mobile/status', { signal: current.signal }).then(async response => {
          if (response.ok) setStatus(await response.json());
        }).catch(() => {});
      }, 100);
    };
    const notify = async (event: Event) => {
      const notice = (event as CustomEvent<WorkbenchNotice>).detail;
      if (!notice?.id || !notice?.title) return;
      if (typeof (window as unknown as { duolaworkMobileNotifier?: unknown }).duolaworkMobileNotifier !== 'undefined') return;
      if ((window as unknown as { duolaworkDesktop?: { isDesktop?: boolean } }).duolaworkDesktop?.isDesktop) return;
      const isAlert = event.type === 'dw-device-alert';
      const maxAge = isAlert ? 120_000 : 30_000;
      const isTest = notice.id.startsWith('device:test:');
      const backgrounded = document.hidden || (isAlert && !document.hasFocus());
      if ((!isTest && !backgrounded) || !('Notification' in window) || Notification.permission !== 'granted'
        || Date.now() - notice.createdAt > maxAge) return;
      const seen = 'dw-notice:' + notice.id;
      if (sessionStorage.getItem(seen)) return;
      sessionStorage.setItem(seen, '1');
      const sound = notice.sound ?? 'soft';
      const silent = sound !== 'system';
      try {
        const worker = await navigator.serviceWorker?.register('/workbench-notifications.js').catch(() => undefined);
        if (worker) {
          const active = await navigator.serviceWorker.ready;
          await active.showNotification(notice.title, {
            ...(notice.body ? { body: notice.body } : {}),
            tag: notice.id,
            data: notice.href,
            silent
          });
        } else {
          const notification = new Notification(notice.title, {
            ...(notice.body ? { body: notice.body } : {}),
            tag: notice.id,
            silent
          });
          notification.onclick = () => { window.focus(); location.assign(notice.href); };
        }
        const file = notificationSoundFile(sound, notice.kind);
        if (file) {
          const audio = new Audio('/sounds/' + file);
          audio.volume = Math.min(1, Math.max(0.1, Number(notice.soundVolume ?? 0.4)));
          void audio.play().catch(() => {});
        }
      } catch { /* A revoked system permission is handled on the next settings visit. */ }
    };
    load();
    mobile.addEventListener('change', load);
    window.addEventListener('dw-mobile-status', load);
    window.addEventListener('dw-notice', notify);
    window.addEventListener('dw-device-alert', notify);
    const interval = setInterval(load, 15_000);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
      current?.abort();
      mobile.removeEventListener('change', load);
      window.removeEventListener('dw-mobile-status', load);
      window.removeEventListener('dw-notice', notify);
      window.removeEventListener('dw-device-alert', notify);
    };
  }, []);

  const turns = status?.turns ?? 0;
  const pending = status?.pending ?? 0;
  if (hidden || !turns && !pending) return null;
  const actions = [
    { count: turns, target: status?.running, label: L('项正在运行', 'running') },
    { count: pending, target: status?.confirmation, label: L('项待确认', 'pending') }
  ];
  return <div className="mobile-control" aria-label={L('工作台状态', 'Workbench status')} data-testid="mobile-control">
    {actions.map(({ count, target, label }) => count > 0 && (
      <button key={label} type="button" disabled={!target} onClick={() => target && open(target)}>{count} {label}</button>
    ))}
  </div>;
}
