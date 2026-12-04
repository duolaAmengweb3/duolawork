import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { readSessionStatus } from './connection.js';
import { makeEventSource } from './sse.js';
import type { PopoutTarget } from '../../src/web/lib/popout.js';

type Callbacks = {
  ended: (reason: 'revoked' | 'signed-out') => void;
  connectionChanged: (online: boolean) => void;
  openReader: (target: PopoutTarget) => void;
  closeReader: () => void;
  error: (message: string) => void;
};

export function installTransport(address: string, token: string | null, callbacks: Callbacks) {
  const originalFetch = window.fetch;
  const originalEvents = window.EventSource;
  const originalOpen = window.open;
  const shellUrl = new URL(window.location.href);
  const scope = new AbortController();
  let signingOut = false;
  let checking: AbortController | undefined;
  const native = Capacitor.isNativePlatform();
  const local = (url: URL) => url.protocol === shellUrl.protocol && url.host === shellUrl.host;
  const protectedPath = (url: URL) => local(url) && url.pathname.startsWith('/api/v2/');
  const invalidate = () => {
    if (!scope.signal.aborted) callbacks.ended(signingOut ? 'signed-out' : 'revoked');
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
    const signal = init?.signal ?? original?.signal;
    if (signal) signals.push(signal);
    const method = init?.method ?? original?.method ?? 'GET';
    const logout = source.pathname === '/api/v2/auth/logout' && method.toUpperCase() === 'POST';
    if (logout) {
      signingOut = true;
      signals.push(AbortSignal.timeout(8_000));
    }
    // Keep ordinary FormData and string bodies intact. Passing a Request stream
    // to Chromium requires HTTP/2 even when the workbench uses HTTP/1.1.
    const body = init?.body !== undefined ? init.body : original?.body ? await original.blob() : undefined;
    try {
      const response = await originalFetch.call(window, address + source.pathname + source.search, {
        ...init, method, body, headers,
        credentials: 'omit', redirect: 'error', mode: 'cors', cache: 'no-store',
        signal: signals.length === 1 ? scope.signal : AbortSignal.any(signals)
      });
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
          events.start();
          window.dispatchEvent(new Event('dw-mobile-status'));
        }
      } catch {
        if (!scope.signal.aborted && !controller.signal.aborted) {
          callbacks.connectionChanged(false);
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
