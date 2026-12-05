import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import {
  isPrivateWorkbenchHost,
  normalizeWorkbenchAddress,
  readSessionStatus,
  WorkbenchOfflineError
} from './connection.js';
import { makeEventSource, type SseDisconnectReason } from './sse.js';
import type { PopoutTarget } from '../../src/web/lib/popout.js';

type Callbacks = {
  ended: (reason: 'revoked' | 'signed-out') => void;
  connectionChanged: (online: boolean, reason?: SseDisconnectReason) => void;
  openReader: (target: PopoutTarget) => void;
  closeReader: () => void;
  error: (message: string) => void;
  alternateAddress?: string;
  onEndpointChanged?: (activeAddress: string, discoveredLanUrl?: string) => void;
};

export function installTransport(address: string, token: string | null, callbacks: Callbacks) {
  const originalFetch = window.fetch;
  const originalEvents = window.EventSource;
  const originalOpen = window.open;
  const shellUrl = new URL(window.location.href);
  const scope = new AbortController();
  let signingOut = false;
  let checking: AbortController | undefined;
  let activeAddress = address;
  let alternateAddress =
    callbacks.alternateAddress && callbacks.alternateAddress !== address ? callbacks.alternateAddress : '';
  let failoverInFlight: Promise<boolean> | null = null;
  const native = Capacitor.isNativePlatform();
  const local = (url: URL) => url.protocol === shellUrl.protocol && url.host === shellUrl.host;
  const protectedPath = (url: URL) => local(url) && url.pathname.startsWith('/api/v2/');
  const invalidate = () => {
    if (!scope.signal.aborted) callbacks.ended(signingOut ? 'signed-out' : 'revoked');
  };

  const tryFailover = async (failedAddress: string): Promise<boolean> => {
    if (!alternateAddress || scope.signal.aborted) return false;
    if (activeAddress !== failedAddress) return true;
    if (failoverInFlight) return failoverInFlight;
    const candidate = alternateAddress;
    failoverInFlight = (async () => {
      try {
        const res = await originalFetch.call(window, candidate + '/api/v2/health', {
          method: 'GET',
          credentials: 'omit',
          redirect: 'error',
          mode: 'cors',
          cache: 'no-store',
          signal: AbortSignal.any([scope.signal, AbortSignal.timeout(2_500)])
        });
        if (!res.ok) return false;
        const body = await res.json().catch(() => null);
        if (body?.status !== 'ok') return false;
        if (activeAddress === failedAddress && candidate !== activeAddress) {
          alternateAddress = activeAddress;
          activeAddress = candidate;
          callbacks.onEndpointChanged?.(activeAddress);
        }
        return true;
      } catch {
        return false;
      } finally {
        failoverInFlight = null;
      }
    })();
    return failoverInFlight;
  };

  const request: typeof fetch = async (input, init) => {
    const source = new URL(input instanceof Request ? input.url : String(input), shellUrl);
    if (!protectedPath(source)) return originalFetch.call(window, input, init);
    const original = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? original?.headers);
    headers.delete('Authorization');
    if (token) headers.set('Authorization', 'Bearer ' + token);
    headers.set('X-DuolaWork-Client', 'mobile-app');
    const signals = [scope.signal];
    const callerSignal = init?.signal ?? original?.signal;
    if (callerSignal) signals.push(callerSignal);
    const method = init?.method ?? original?.method ?? 'GET';
    const upperMethod = method.toUpperCase();
    const idempotent = upperMethod === 'GET' || upperMethod === 'HEAD';
    const logout = source.pathname === '/api/v2/auth/logout' && upperMethod === 'POST';
    if (logout) {
      signingOut = true;
      signals.push(AbortSignal.timeout(8_000));
    }
    // Keep ordinary FormData and string bodies intact. Passing a Request stream
    // to Chromium requires HTTP/2 even when the workbench uses HTTP/1.1.
    const body = init?.body !== undefined ? init.body : original?.body ? await original.blob() : undefined;
    const buildInit = (): RequestInit => ({
      ...init,
      method,
      body,
      headers,
      credentials: 'omit',
      redirect: 'error',
      mode: 'cors',
      cache: 'no-store',
      signal: signals.length === 1 ? scope.signal : AbortSignal.any(signals)
    });

    try {
      let usedAddress = activeAddress;
      let response: Response;
      try {
        response = await originalFetch.call(window, usedAddress + source.pathname + source.search, buildInit());
      } catch (err) {
        if (idempotent && alternateAddress && !scope.signal.aborted && !callerSignal?.aborted) {
          const switched = await tryFailover(usedAddress);
          if (switched) {
            usedAddress = activeAddress;
            response = await originalFetch.call(window, usedAddress + source.pathname + source.search, buildInit());
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }

      if (response.status === 503 && idempotent && alternateAddress && !scope.signal.aborted && !callerSignal?.aborted) {
        const switched = await tryFailover(usedAddress);
        if (switched) {
          response = await originalFetch.call(window, activeAddress + source.pathname + source.search, buildInit());
        }
      }

      if (response.status === 401) invalidate();
      else if (source.pathname === '/api/v2/auth/status' && response.ok) {
        if (await readSessionStatus(response.clone()).catch(() => undefined) === false) invalidate();
      }
      return response;
    } finally {
      if (logout) invalidate();
    }
  };

  const events = makeEventSource(request, invalidate, callbacks.connectionChanged);
  window.fetch = request;
  window.EventSource = events.EventSource as unknown as typeof EventSource;
  const runtime = {
    openReader: callbacks.openReader,
    closeReader: callbacks.closeReader,
    fetchMedia: async (path: string, signal: AbortSignal) => {
      const response = await request(path, { signal });
      if (!response.ok) throw new Error('媒体读取失败');
      return response.blob();
    }
  };
  const host = window as Window & { duolaworkMobile?: typeof runtime };
  host.duolaworkMobile = runtime;

  const download = async (url: URL, name: string) => {
    const response = await request(url);
    if (!response.ok) throw new Error('文件下载失败');
    const disposition = response.headers.get('content-disposition') || '';
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
    let filename = name || /filename="?([^";]+)/i.exec(disposition)?.[1] || 'duolawork-file';
    if (encoded) {
      try { filename = decodeURIComponent(encoded); } catch { /* Keep the fallback filename. */ }
    }
    filename = filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 140).replace(/^\.+/, '') || 'duolawork-file';
    const blob = await response.blob();
    if (scope.signal.aborted) return;
    if (!native) {
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.dataset.dwBrowserExport = 'true';
      link.href = href;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      return;
    }
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reject;
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
      reader.readAsDataURL(blob);
    });
    if (scope.signal.aborted) return;
    const file = 'duolawork/' + Date.now() + '/' + filename;
    const written = await Filesystem.writeFile({ path: file, data, directory: Directory.Cache, recursive: true });
    if (scope.signal.aborted) return;
    await Share.share({ title: filename, files: [written.uri] });
  };

  const external = (url: URL) => {
    if (native) {
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        void Browser.open({ url: url.href }).catch(() => callbacks.error('无法打开链接'));
      } else if (url.protocol === 'mailto:' || url.protocol === 'tel:') {
        window.location.href = url.href;
      }
    } else {
      originalOpen.call(window, url.href, '_blank', 'noopener,noreferrer');
    }
  };
  window.open = (raw?: string | URL, target?: string, features?: string) => {
    if (!raw) return native ? null : originalOpen.call(window, raw, target, features);
    const url = new URL(String(raw), shellUrl);
    if (protectedPath(url)) {
      void download(url, '').catch(() => callbacks.error('无法打开文件'));
      return null;
    }
    if (local(url) && !native) return originalOpen.call(window, raw, target, features);
    external(url);
    return null;
  };
  const click = (event: MouseEvent) => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!(link instanceof HTMLAnchorElement) || link.dataset.dwBrowserExport) return;
    const url = new URL(link.href, shellUrl);
    if (protectedPath(url) || (link.hasAttribute('download') && url.protocol === 'blob:')) {
      event.preventDefault();
      void download(url, link.download).catch(() => callbacks.error('无法下载或保存文件'));
    } else if (!local(url) && ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol)) {
      event.preventDefault();
      external(url);
    }
  };
  document.addEventListener('click', click, true);

  const probeLanUpgrade = async () => {
    try {
      const res = await request('/api/v2/remote-access/endpoints', {
        signal: AbortSignal.any([scope.signal, AbortSignal.timeout(3_000)])
      });
      if (!res.ok || scope.signal.aborted) return;
      const payload = await res.json().catch(() => null);
      const rawLan = typeof payload?.lanUrl === 'string' ? payload.lanUrl.trim() : '';
      if (!rawLan) return;
      let lanUrl = '';
      try {
        lanUrl = normalizeWorkbenchAddress(rawLan);
        if (!isPrivateWorkbenchHost(new URL(lanUrl).hostname)) return;
      } catch {
        return;
      }
      if (lanUrl === activeAddress) {
        callbacks.onEndpointChanged?.(activeAddress, lanUrl);
        return;
      }
      const probe = await originalFetch.call(window, lanUrl + '/api/v2/health', {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        mode: 'cors',
        cache: 'no-store',
        signal: AbortSignal.any([scope.signal, AbortSignal.timeout(800)])
      }).catch(() => null);
      if (scope.signal.aborted) return;
      const health = probe?.ok ? await probe.json().catch(() => null) : null;
      if (health?.status === 'ok') {
        try {
          if (!isPrivateWorkbenchHost(new URL(activeAddress).hostname)) {
            alternateAddress = activeAddress;
          }
        } catch {
          /* keep existing alternateAddress */
        }
        activeAddress = lanUrl;
        events.start();
        callbacks.onEndpointChanged?.(activeAddress, lanUrl);
      } else {
        try {
          if (!isPrivateWorkbenchHost(new URL(activeAddress).hostname)) {
            alternateAddress = lanUrl;
          }
        } catch {
          /* ignore */
        }
        callbacks.onEndpointChanged?.(activeAddress, lanUrl);
      }
    } catch {
      /* ignore optional LAN probe failure */
    }
  };

  const pause = () => {
    checking?.abort();
    checking = undefined;
    events.pause();
  };
  return {
    resume: async () => {
      if (checking || scope.signal.aborted) return;
      const controller = checking = new AbortController();
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
        const status = await readSessionStatus(await request('/api/v2/auth/status', { signal }));
        if (status && !scope.signal.aborted && !controller.signal.aborted) {
          callbacks.connectionChanged(true);
          events.start();
          window.dispatchEvent(new Event('dw-mobile-status'));
          void probeLanUpgrade();
        }
      } catch (err) {
        if (!scope.signal.aborted && !controller.signal.aborted) {
          callbacks.connectionChanged(false, err instanceof WorkbenchOfflineError ? 'host_offline' : 'network');
          events.start();
        }
      } finally {
        if (checking === controller) checking = undefined;
      }
    },
    pause,
    close() {
      scope.abort();
      pause();
      events.close();
      window.fetch = originalFetch;
      window.EventSource = originalEvents;
      window.open = originalOpen;
      delete host.duolaworkMobile;
      document.removeEventListener('click', click, true);
    }
  };
}
