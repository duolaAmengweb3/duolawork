import { randomUUID, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';

const offlineMessage = '桌面端窗口未打开或正在重启，请打开 DuolaWork 窗口后重试';
const loopback = (address?: string) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address ?? '');
export function bridgeAuthorized(req: http.IncomingMessage, token: string) {
  const provided = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
  const actual = Buffer.from(provided);
  const expected = Buffer.from(token);
  return loopback(req.socket.remoteAddress) && expected.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected);
}

export class DesktopHost {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  private socket?: WebSocket;
  private readonly pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  onConnection?: (connected: boolean) => void;
  constructor(readonly token: string) {}
  get connected() { return this.socket?.readyState === WebSocket.OPEN; }
  attach(server: http.Server) {
    server.on('upgrade', (req, socket, head) => {
      if (new URL(req.url ?? '/', 'http://localhost').pathname !== '/api/v2/internal/desktop-host') return;
      if (!bridgeAuthorized(req, this.token) || req.headers.origin) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      this.server.handleUpgrade(req, socket, head, client => {
        this.socket?.close(1000, 'Reconnected');
        this.failPending();
        this.socket = client;
        client.on('message', raw => {
          try {
            const result = JSON.parse(raw.toString());
            const pending = this.pending.get(result.id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pending.delete(result.id);
            if (result.error) pending.reject(new Error(String(result.error)));
            else pending.resolve(result.result);
          } catch { /* Invalid responses cannot complete an outstanding request. */ }
        });
        client.on('error', () => client.close());
        client.on('close', () => {
          if (this.socket !== client) return;
          this.socket = undefined;
          this.failPending();
          this.onConnection?.(false);
        });
        this.onConnection?.(true);
      });
    });
  }
  call<T = any>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    const socket = this.socket;
    if (!socket || !this.connected) return Promise.reject(new Error(offlineMessage));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('桌面端操作超时，请重试'));
      }, 120_000).unref();
      this.pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, args }), error => {
        if (error) { clearTimeout(timer); this.pending.delete(id); reject(new Error(offlineMessage)); }
      });
    });
  }
  private failPending() {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error(offlineMessage)); }
    this.pending.clear();
  }
  close() {
    this.socket?.close();
    this.failPending();
    this.server.close();
  }
}

export function connectDesktopHost(url: string, token: string, handler: (method: string, args: any) => Promise<unknown>) {
  let stopped = false;
  let socket: WebSocket;
  let timer: NodeJS.Timeout | undefined;
  let readyResolve: () => void;
  let readyReject: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const startup = setTimeout(() => readyReject(new Error('后台连接超时')), 15_000).unref();
  const connect = () => {
    if (stopped) return;
    const connection = new WebSocket(url.replace(/^http/, 'ws') + '/api/v2/internal/desktop-host',
      { headers: { Authorization: 'Bearer ' + token } });
    socket = connection;
    socket.once('open', () => { clearTimeout(startup); readyResolve(); });
    socket.on('message', async raw => {
      let request: { id: string; method: string; args: any };
      try { request = JSON.parse(raw.toString()); } catch { return; }
      try {
        const result = await handler(request.method, request.args);
        if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ id: request.id, result }));
      } catch (error) {
        if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ id: request.id, error: (error as Error).message }));
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => { if (!stopped) timer = setTimeout(connect, 1000).unref(); });
  };
  connect();
  return { ready, close() { stopped = true; clearTimeout(startup); clearTimeout(timer); socket?.close(); } };
}
