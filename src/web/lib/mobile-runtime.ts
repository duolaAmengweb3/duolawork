import { useEffect, useState } from 'react';
import type { PopoutTarget } from './popout.js';

interface MobileRuntime {
  fetchMedia: (path: string, signal: AbortSignal) => Promise<Blob>;
  openReader: (target: PopoutTarget) => void;
  closeReader: () => void;
}

export function mobileRuntime() {
  return typeof window === 'undefined' ? undefined
    : (window as Window & { duolaworkMobile?: MobileRuntime }).duolaworkMobile;
}

export function useWorkbenchMedia(source: string | undefined) {
  const runtime = mobileRuntime();
  const remote = runtime && source?.startsWith('/api/v2/') ? source : undefined;
  const [resolved, setResolved] = useState<{ path: string; url: string }>();
  useEffect(() => {
    if (!remote || !runtime) return;
    const controller = new AbortController();
    let url = '';
    void runtime.fetchMedia(remote, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setResolved({ path: remote, url });
    }).catch(() => {});
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [remote, runtime]);
  return remote ? (resolved?.path === remote ? resolved.url : undefined) : source;
}
