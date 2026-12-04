import { useEffect, useState } from 'react';
import { useI18n } from './lib/i18n.js';
import type { MobileStatus, MobileTarget, WorkbenchNotice } from '../shared/notification-types.js';

export default function MobileControl({ open }: { open: (target: MobileTarget) => void }) {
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
      if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted'
        || Date.now() - notice.createdAt > 30_000) return;
      const seen = 'dw-notice:' + notice.id;
      if (sessionStorage.getItem(seen)) return;
      sessionStorage.setItem(seen, '1');
      try {
        const worker = await navigator.serviceWorker?.register('/workbench-notifications.js').catch(() => undefined);
        if (worker) {
          const active = await navigator.serviceWorker.ready;
          await active.showNotification(notice.title, { tag: notice.id, data: notice.href });
        } else {
          const notification = new Notification(notice.title, { tag: notice.id });
          notification.onclick = () => { window.focus(); location.assign(notice.href); };
        }
      } catch { /* A revoked system permission is handled on the next settings visit. */ }
    };
    load();
    mobile.addEventListener('change', load);
    window.addEventListener('dw-mobile-status', load);
    window.addEventListener('dw-notice', notify);
    const interval = setInterval(load, 15_000);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
      current?.abort();
      mobile.removeEventListener('change', load);
      window.removeEventListener('dw-mobile-status', load);
      window.removeEventListener('dw-notice', notify);
    };
  }, []);

  return <div className="mobile-control" aria-label={L('工作台状态', 'Workbench status')} data-testid="mobile-control">
    <button type="button" disabled={!status?.running} onClick={() => open(status!.running!)}>
      {L(`${status?.nodes ?? 0} 节点 · ${status?.turns ?? 0} 运行`, `${status?.nodes ?? 0} nodes · ${status?.turns ?? 0} running`)}
    </button>
    <button type="button" disabled={!status?.confirmation} onClick={() => open(status!.confirmation!)}>
      {L(`${status?.pending ?? 0} 项待确认`, `${status?.pending ?? 0} pending`)}
    </button>
  </div>;
}
