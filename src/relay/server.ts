import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  FRAME_TYPE,
  MAX_CHUNK_BYTES,
  decodeFrame,
  encodeFrame,
  normalizeWsCloseCode,
  rawDataToBuffer,
  sanitizeHttpHeaders
} from './protocol.js';

export interface RelayServerOptions {
  hostToken: string;
  graceWindowMs?: number;
  recentDisconnectWindowMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  maxPendingRequests?: number;
  maxBodyBytes?: number;
  mobileOrigins?: string[];
  clock?: () => number;
}

interface HostSession {
  id: number;
  ws: WebSocket;
  lastPongAt: number;
  pingTimer: NodeJS.Timeout | null;
}

interface PendingHttpStream {
  streamId: number;
  hostId: number;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  done: boolean;
}

interface PendingWsStream {
  streamId: number;
  hostId: number;
  socket: Duplex;
  req: http.IncomingMessage;
  head: Buffer;
  opened: boolean;
  clientWs: WebSocket | null;
  earlyFrames: Array<{ type: number; payload: Buffer }>;
  openTimer: NodeJS.Timeout | null;
}

interface GraceWaiter {
  resolve: (host: HostSession | null) => void;
  cleanup: () => void;
}

const DEFAULT_MOBILE_CORS_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'capacitor://localhost'
]);

function sha256Buf(raw: string): Buffer {
  return createHash('sha256').update(raw).digest();
}

export class RelayServer {
  private readonly hostTokenHash: Buffer;
  private readonly graceWindowMs: number;
  private readonly recentDisconnectWindowMs: number;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly maxPendingRequests: number;
  private readonly maxBodyBytes: number;
  private readonly mobileOrigins: Set<string>;
  private readonly clock: () => number;

  private readonly hostWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  private readonly clientWss = new WebSocketServer({ noServer: true, maxPayload: 40 * 1024 * 1024 });

  private httpServer: http.Server | null = null;
  private activeHost: HostSession | null = null;
  private nextHostId = 1;
  private nextStreamId = 1;
  private lastConnectedAt = 0;
  private lastDisconnectedAt = 0;
  private closed = false;

  private readonly httpStreams = new Map<number, PendingHttpStream>();
  private readonly wsStreams = new Map<number, PendingWsStream>();
  private readonly graceQueue: GraceWaiter[] = [];

  constructor(options: RelayServerOptions) {
    if (!options.hostToken || options.hostToken.trim().length < 8) {
      throw new Error('RelayServer requires a valid hostToken');
    }
    this.hostTokenHash = sha256Buf(options.hostToken.trim());
    this.graceWindowMs = options.graceWindowMs ?? 2500;
    this.recentDisconnectWindowMs = options.recentDisconnectWindowMs ?? 15_000;
    this.pingIntervalMs = options.pingIntervalMs ?? 5000;
    this.pongTimeoutMs = options.pongTimeoutMs ?? 10_000;
    this.maxPendingRequests = options.maxPendingRequests ?? 64;
    this.maxBodyBytes = options.maxBodyBytes ?? 60 * 1024 * 1024;
    this.mobileOrigins = new Set(DEFAULT_MOBILE_CORS_ORIGINS);
    for (const rawOrigin of options.mobileOrigins ?? []) {
      const normalized = String(rawOrigin || '').trim().replace(/\/+$/, '');
      if (normalized) this.mobileOrigins.add(normalized);
    }
    this.clock = options.clock ?? Date.now;
  }

  public getStatus(): {
    status: 'ok';
    hostOnline: boolean;
    lastConnectedAt: string | null;
    lastDisconnectedAt: string | null;
  } {
    return {
      status: 'ok',
      hostOnline: Boolean(this.activeHost && this.activeHost.ws.readyState === WebSocket.OPEN),
      lastConnectedAt: this.lastConnectedAt ? new Date(this.lastConnectedAt).toISOString() : null,
      lastDisconnectedAt: this.lastDisconnectedAt ? new Date(this.lastDisconnectedAt).toISOString() : null
    };
  }

  public async listen(port = 8790, host = '127.0.0.1'): Promise<{ port: number; url: string }> {
    if (this.httpServer) {
      const addr = this.httpServer.address() as { port: number };
      return { port: addr.port, url: `http://${host}:${addr.port}` };
    }
    this.closed = false;
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    this.httpServer = server;
    const addr = server.address() as { port: number };
    return { port: addr.port, url: `http://${host}:${addr.port}` };
  }

  public async close(): Promise<void> {
    this.closed = true;
    const waiting = this.graceQueue.splice(0);
    for (const waiter of waiting) {
      waiter.cleanup();
      waiter.resolve(null);
    }

    if (this.activeHost) {
      this.teardownHost(this.activeHost, false);
      this.activeHost = null;
    }

    for (const stream of this.httpStreams.values()) {
      this.failHttpStream(stream, 503, '中继服务正在关闭');
    }
    this.httpStreams.clear();

    for (const wsStream of this.wsStreams.values()) {
      this.closeWsStream(wsStream, 1001, 'Relay closing');
    }
    this.wsStreams.clear();

    await new Promise<void>(resolve => {
      this.hostWss.close(() => resolve());
    });
    await new Promise<void>(resolve => {
      this.clientWss.close(() => resolve());
    });

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          srv.closeAllConnections?.();
          resolve();
        }, 500);
        srv.close(() => {
          clearTimeout(timer);
          resolve();
        });
        srv.closeAllConnections?.();
      });
    }
  }

  private allocateStreamId(): number {
    const id = this.nextStreamId;
    this.nextStreamId = this.nextStreamId >= 0x7fff_ffff ? 1 : this.nextStreamId + 1;
    return id;
  }

  private verifyHostAuth(req: http.IncomingMessage): boolean {
    const header = String(req.headers.authorization || '').trim();
    const token = /^Bearer (.+)$/i.exec(header)?.[1]?.trim() || '';
    if (!token) return false;
    return timingSafeEqual(sha256Buf(token), this.hostTokenHash);
  }

  private applyMobileCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    if (origin && this.mobileOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Last-Event-ID, X-DuolaWork-Client, Prefer');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-DuolaWork-Sha256');
      res.setHeader('Access-Control-Allow-Credentials', 'false');
      return true;
    }
    return false;
  }

  private writeOfflineHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const corsAllowed = this.applyMobileCorsHeaders(req, res);
    res.setHeader('Retry-After', '3');
    if ((req.method || 'GET').toUpperCase() === 'OPTIONS' && corsAllowed) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error: 'workbench_offline',
        status: 'offline',
        retryAfterMs: 3000,
        message: '你的电脑当前离线或已休眠，唤醒电脑后将自动恢复连接'
      })
    );
  }

  private acquireHost(signal: AbortSignal): Promise<HostSession | null> {
    if (this.closed) return Promise.resolve(null);
    if (this.activeHost && this.activeHost.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.activeHost);
    }
    const recentlyDisconnected =
      this.lastDisconnectedAt > 0 &&
      this.graceWindowMs > 0 &&
      this.clock() - this.lastDisconnectedAt <= this.recentDisconnectWindowMs;
    if (!recentlyDisconnected || this.graceQueue.length >= this.maxPendingRequests || signal.aborted) {
      return Promise.resolve(null);
    }

    return new Promise<HostSession | null>(resolve => {
      let settled = false;
      const finish = (host: HostSession | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(host);
      };
      const timer = setTimeout(() => {
        const idx = this.graceQueue.indexOf(waiter);
        if (idx >= 0) this.graceQueue.splice(idx, 1);
        finish(null);
      }, this.graceWindowMs);
      timer.unref?.();

      const onAbort = () => {
        const idx = this.graceQueue.indexOf(waiter);
        if (idx >= 0) this.graceQueue.splice(idx, 1);
        finish(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const waiter: GraceWaiter = {
        resolve: finish,
        cleanup
      };
      this.graceQueue.push(waiter);
    });
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (parsedUrl.pathname === '/_relay/status' && (req.method || 'GET').toUpperCase() === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(this.getStatus()));
      return;
    }

    const fastHost =
      !this.closed && this.activeHost && this.activeHost.ws.readyState === WebSocket.OPEN ? this.activeHost : null;
    if (fastHost) {
      this.forwardHttpToHost(fastHost, req, res);
      return;
    }

    const earlyChunks: Buffer[] = [];
    let earlyBytes = 0;
    let earlyEnded = false;
    let earlyErrored = false;
    let bodyTooLarge = false;
    const onEarlyData = (raw: Buffer) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      earlyBytes += chunk.length;
      if (earlyBytes > this.maxBodyBytes) {
        bodyTooLarge = true;
        req.destroy();
        return;
      }
      earlyChunks.push(chunk);
    };
    const onEarlyEnd = () => { earlyEnded = true; };
    const onEarlyErr = () => { earlyErrored = true; };
    req.on('data', onEarlyData);
    req.once('end', onEarlyEnd);
    req.once('error', onEarlyErr);

    const ac = new AbortController();
    const onPrematureClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.once('close', onPrematureClose);

    const host = await this.acquireHost(ac.signal);
    res.removeListener('close', onPrematureClose);
    req.removeListener('data', onEarlyData);
    req.removeListener('end', onEarlyEnd);
    req.removeListener('error', onEarlyErr);

    if (ac.signal.aborted || res.destroyed || this.closed || earlyErrored) return;
    if (bodyTooLarge) {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'payload_too_large', message: '请求体超出最大限制' }));
      return;
    }
    if (!host || host.ws.readyState !== WebSocket.OPEN) {
      this.writeOfflineHttp(req, res);
      return;
    }
    this.forwardHttpToHost(host, req, res, earlyChunks, earlyEnded);
  }

  private forwardHttpToHost(
    host: HostSession,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    earlyChunks: Buffer[] = [],
    earlyEnded = false
  ): void {
    const streamId = this.allocateStreamId();
    const stream: PendingHttpStream = { streamId, hostId: host.id, req, res, done: false };
    this.httpStreams.set(streamId, stream);

    const sendFrame = (type: number, payload?: Buffer | Uint8Array | string) => {
      if (host.ws.readyState !== WebSocket.OPEN) return false;
      host.ws.send(encodeFrame(type, streamId, payload));
      return true;
    };

    const headJson = JSON.stringify({
      method: req.method || 'GET',
      url: req.url || '/',
      headers: sanitizeHttpHeaders(req.headers)
    });
    if (!sendFrame(FRAME_TYPE.HTTP_REQ_HEAD, headJson)) {
      this.httpStreams.delete(streamId);
      this.writeOfflineHttp(req, res);
      return;
    }

    let reqBodyBytes = 0;
    for (const chunk of earlyChunks) {
      reqBodyBytes += chunk.length;
      for (let off = 0; off < chunk.length; off += MAX_CHUNK_BYTES) {
        const slice = chunk.subarray(off, Math.min(chunk.length, off + MAX_CHUNK_BYTES));
        if (!sendFrame(FRAME_TYPE.HTTP_REQ_DATA, slice)) return;
      }
    }
    if (earlyEnded) {
      sendFrame(FRAME_TYPE.HTTP_REQ_END);
    }

    let backpressureTimer: NodeJS.Timeout | null = null;
    const clearBackpressure = () => {
      if (backpressureTimer) {
        clearTimeout(backpressureTimer);
        backpressureTimer = null;
      }
    };

    const onClose = () => {
      clearBackpressure();
      if (!res.writableEnded && !stream.done) {
        stream.done = true;
        this.httpStreams.delete(streamId);
        if (host.ws.readyState === WebSocket.OPEN) {
          host.ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
        }
      }
    };
    res.on('close', onClose);

    if (earlyEnded) return;

    req.on('data', (rawChunk: Buffer) => {
      if (stream.done) return;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      reqBodyBytes += chunk.length;
      if (reqBodyBytes > this.maxBodyBytes) {
        req.destroy();
        this.failHttpStream(stream, 413, '请求体超出最大限制');
        if (host.ws.readyState === WebSocket.OPEN) {
          host.ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
        }
        return;
      }
      for (let off = 0; off < chunk.length; off += MAX_CHUNK_BYTES) {
        const slice = chunk.subarray(off, Math.min(chunk.length, off + MAX_CHUNK_BYTES));
        if (!sendFrame(FRAME_TYPE.HTTP_REQ_DATA, slice)) return;
      }
      if (host.ws.bufferedAmount > 2 * 1024 * 1024 && !req.isPaused()) {
        req.pause();
        const pollDrain = () => {
          if (stream.done || host.ws.readyState !== WebSocket.OPEN) {
            clearBackpressure();
            return;
          }
          if (host.ws.bufferedAmount <= 1024 * 1024) {
            clearBackpressure();
            req.resume();
            return;
          }
          backpressureTimer = setTimeout(pollDrain, 15);
          backpressureTimer.unref?.();
        };
        backpressureTimer = setTimeout(pollDrain, 15);
        backpressureTimer.unref?.();
      }
    });

    req.on('end', () => {
      clearBackpressure();
      if (stream.done) return;
      sendFrame(FRAME_TYPE.HTTP_REQ_END);
    });

    req.on('error', () => {
      clearBackpressure();
      if (stream.done) return;
      stream.done = true;
      this.httpStreams.delete(streamId);
      if (host.ws.readyState === WebSocket.OPEN) {
        host.ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
      }
    });
  }

  private async handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (parsedUrl.pathname === '/_relay/host') {
      if (!this.verifyHostAuth(req) || this.closed) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.hostWss.handleUpgrade(req, socket, head, ws => {
        this.attachHost(ws);
      });
      return;
    }

    const ac = new AbortController();
    const onSocketClose = () => ac.abort();
    socket.once('close', onSocketClose);
    const host = await this.acquireHost(ac.signal);
    socket.removeListener('close', onSocketClose);
    if (ac.signal.aborted || socket.destroyed || this.closed) {
      socket.destroy();
      return;
    }
    if (!host || host.ws.readyState !== WebSocket.OPEN) {
      socket.write(
        'HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"error":"workbench_offline"}'
      );
      socket.destroy();
      return;
    }

    const streamId = this.allocateStreamId();
    const wsStream: PendingWsStream = {
      streamId,
      hostId: host.id,
      socket,
      req,
      head,
      opened: false,
      clientWs: null,
      earlyFrames: [],
      openTimer: null
    };
    this.wsStreams.set(streamId, wsStream);

    wsStream.openTimer = setTimeout(() => {
      if (!wsStream.opened && this.wsStreams.get(streamId) === wsStream) {
        this.wsStreams.delete(streamId);
        if (host.ws.readyState === WebSocket.OPEN) {
          host.ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
        }
        if (!socket.destroyed) {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          socket.destroy();
        }
      }
    }, 8000);
    wsStream.openTimer.unref?.();

    const onPreOpenClose = () => {
      if (!wsStream.opened && this.wsStreams.get(streamId) === wsStream) {
        if (wsStream.openTimer) clearTimeout(wsStream.openTimer);
        this.wsStreams.delete(streamId);
        if (host.ws.readyState === WebSocket.OPEN) {
          host.ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
        }
      }
    };
    socket.once('close', onPreOpenClose);

    host.ws.send(
      encodeFrame(
        FRAME_TYPE.WS_OPEN,
        streamId,
        JSON.stringify({ url: req.url || '/', headers: sanitizeHttpHeaders(req.headers) })
      )
    );
  }

  private attachHost(ws: WebSocket): void {
    const prior = this.activeHost;
    const now = this.clock();
    const session: HostSession = {
      id: this.nextHostId++,
      ws,
      lastPongAt: now,
      pingTimer: null
    };

    // Atomic takeover: point activeHost to the new session before tearing down any prior socket.
    this.activeHost = session;
    this.lastConnectedAt = now;

    if (prior) {
      this.teardownHost(prior, false);
    }

    session.pingTimer = setInterval(() => {
      if (this.activeHost !== session || ws.readyState !== WebSocket.OPEN) return;
      if (this.clock() - session.lastPongAt > this.pongTimeoutMs) {
        ws.terminate();
        return;
      }
      const tsBuf = Buffer.allocUnsafe(8);
      tsBuf.writeDoubleBE(this.clock(), 0);
      ws.send(encodeFrame(FRAME_TYPE.PING, 0, tsBuf));
    }, this.pingIntervalMs);
    session.pingTimer.unref?.();

    ws.on('message', raw => {
      const frame = decodeFrame(raw);
      if (!frame) return;
      session.lastPongAt = this.clock();
      this.handleHostFrame(session, frame);
    });

    ws.on('pong', () => {
      session.lastPongAt = this.clock();
    });

    ws.on('close', () => {
      this.teardownHost(session, true);
    });

    ws.on('error', () => {
      this.teardownHost(session, true);
    });

    const waiting = this.graceQueue.splice(0);
    for (const waiter of waiting) {
      waiter.resolve(session);
    }
  }

  private teardownHost(session: HostSession, recordDisconnect: boolean): void {
    if (session.pingTimer) {
      clearInterval(session.pingTimer);
      session.pingTimer = null;
    }
    const wasActive = this.activeHost === session;
    if (wasActive) {
      this.activeHost = null;
      if (recordDisconnect) {
        this.lastDisconnectedAt = this.clock();
      }
    }
    if (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING) {
      try {
        session.ws.terminate();
      } catch {
        // ignore
      }
    }

    for (const [streamId, stream] of this.httpStreams) {
      if (stream.hostId === session.id) {
        this.httpStreams.delete(streamId);
        this.failHttpStream(stream, 503, '工作台连接已中断');
      }
    }
    for (const [streamId, wsStream] of this.wsStreams) {
      if (wsStream.hostId === session.id) {
        this.wsStreams.delete(streamId);
        this.closeWsStream(wsStream, 1011, 'Host disconnected');
      }
    }
  }

  private handleHostFrame(
    session: HostSession,
    frame: { type: number; streamId: number; payload: Buffer }
  ): void {
    if (frame.type === FRAME_TYPE.PING) {
      if (session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(encodeFrame(FRAME_TYPE.PONG, 0, frame.payload));
      }
      return;
    }
    if (frame.type === FRAME_TYPE.PONG) {
      return;
    }

    if (
      frame.type === FRAME_TYPE.HTTP_RES_HEAD ||
      frame.type === FRAME_TYPE.HTTP_RES_DATA ||
      frame.type === FRAME_TYPE.HTTP_RES_END
    ) {
      const stream = this.httpStreams.get(frame.streamId);
      if (!stream || stream.hostId !== session.id || stream.done) return;
      if (frame.type === FRAME_TYPE.HTTP_RES_HEAD) {
        try {
          const meta = JSON.parse(frame.payload.toString('utf8')) as {
            statusCode?: number;
            headers?: Record<string, string | string[]>;
          };
          const cleanHeaders = sanitizeHttpHeaders(meta.headers || {});
          stream.res.writeHead(meta.statusCode || 200, cleanHeaders);
          stream.res.flushHeaders?.();
        } catch {
          this.httpStreams.delete(stream.streamId);
          this.failHttpStream(stream, 502, '响应头解析失败');
        }
        return;
      }
      if (frame.type === FRAME_TYPE.HTTP_RES_DATA) {
        if (!stream.res.destroyed && !stream.res.writableEnded) {
          stream.res.write(frame.payload);
        }
        return;
      }
      stream.done = true;
      this.httpStreams.delete(stream.streamId);
      if (!stream.res.writableEnded) {
        stream.res.end();
      }
      return;
    }

    if (frame.type === FRAME_TYPE.STREAM_RESET) {
      const httpStream = this.httpStreams.get(frame.streamId);
      if (httpStream && httpStream.hostId === session.id) {
        this.httpStreams.delete(frame.streamId);
        this.failHttpStream(httpStream, 502, '上游工作台处理中断');
        return;
      }
      const wsStream = this.wsStreams.get(frame.streamId);
      if (wsStream && wsStream.hostId === session.id) {
        this.wsStreams.delete(frame.streamId);
        this.closeWsStream(wsStream, 1011, 'Upstream reset');
      }
      return;
    }

    const wsStream = this.wsStreams.get(frame.streamId);
    if (!wsStream || wsStream.hostId !== session.id) return;

    if (frame.type === FRAME_TYPE.WS_OPEN_OK) {
      if (wsStream.opened) return;
      wsStream.opened = true;
      if (wsStream.openTimer) {
        clearTimeout(wsStream.openTimer);
        wsStream.openTimer = null;
      }
      if (wsStream.socket.destroyed) {
        this.wsStreams.delete(wsStream.streamId);
        if (session.ws.readyState === WebSocket.OPEN) {
          session.ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, wsStream.streamId));
        }
        return;
      }
      this.clientWss.handleUpgrade(wsStream.req, wsStream.socket, wsStream.head, clientWs => {
        wsStream.clientWs = clientWs;
        for (const pending of wsStream.earlyFrames.splice(0)) {
          this.forwardWsFrameToClient(wsStream, pending.type, pending.payload);
        }
        clientWs.on('message', (data, isBinary) => {
          if (session.ws.readyState !== WebSocket.OPEN) return;
          session.ws.send(
            encodeFrame(
              isBinary ? FRAME_TYPE.WS_DATA_BIN : FRAME_TYPE.WS_DATA_TEXT,
              wsStream.streamId,
              rawDataToBuffer(data)
            )
          );
        });
        clientWs.on('close', (code, reason) => {
          this.wsStreams.delete(wsStream.streamId);
          if (session.ws.readyState === WebSocket.OPEN) {
            const payload = JSON.stringify({
              code: normalizeWsCloseCode(code) ?? 1000,
              reason: reason ? reason.toString('utf8') : ''
            });
            session.ws.send(encodeFrame(FRAME_TYPE.WS_CLOSE, wsStream.streamId, payload));
          }
        });
        clientWs.on('error', () => {
          this.wsStreams.delete(wsStream.streamId);
          if (session.ws.readyState === WebSocket.OPEN) {
            session.ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, wsStream.streamId));
          }
        });
      });
      return;
    }

    if (frame.type === FRAME_TYPE.WS_DATA_TEXT || frame.type === FRAME_TYPE.WS_DATA_BIN) {
      if (!wsStream.clientWs) {
        wsStream.earlyFrames.push({ type: frame.type, payload: frame.payload });
        return;
      }
      this.forwardWsFrameToClient(wsStream, frame.type, frame.payload);
      return;
    }

    if (frame.type === FRAME_TYPE.WS_CLOSE) {
      this.wsStreams.delete(wsStream.streamId);
      let code: number | undefined;
      let reason = '';
      try {
        const parsed = JSON.parse(frame.payload.toString('utf8')) as { code?: number; reason?: string };
        code = normalizeWsCloseCode(parsed.code);
        reason = typeof parsed.reason === 'string' ? parsed.reason : '';
      } catch {
        // ignore close metadata
      }
      this.closeWsStream(wsStream, code, reason);
    }
  }

  private forwardWsFrameToClient(wsStream: PendingWsStream, type: number, payload: Buffer): void {
    const clientWs = wsStream.clientWs;
    if (!clientWs || clientWs.readyState !== WebSocket.OPEN) return;
    if (type === FRAME_TYPE.WS_DATA_BIN) {
      clientWs.send(payload, { binary: true });
    } else {
      clientWs.send(payload.toString('utf8'), { binary: false });
    }
  }

  private failHttpStream(stream: PendingHttpStream, status: number, message: string): void {
    stream.done = true;
    try {
      if (!stream.res.headersSent) {
        this.applyMobileCorsHeaders(stream.req, stream.res);
        stream.res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        stream.res.end(
          JSON.stringify({
            error: status === 503 ? 'workbench_offline' : 'relay_error',
            status: status === 503 ? 'offline' : 'error',
            message
          })
        );
      } else if (!stream.res.destroyed) {
        stream.res.destroy();
      }
    } catch {
      // ignore socket write error
    }
  }

  private closeWsStream(wsStream: PendingWsStream, code?: number, reason = ''): void {
    if (wsStream.openTimer) {
      clearTimeout(wsStream.openTimer);
      wsStream.openTimer = null;
    }
    if (wsStream.clientWs) {
      if (wsStream.clientWs.readyState === WebSocket.OPEN || wsStream.clientWs.readyState === WebSocket.CONNECTING) {
        try {
          const valid = normalizeWsCloseCode(code);
          if (valid !== undefined) wsStream.clientWs.close(valid, reason);
          else wsStream.clientWs.close();
        } catch {
          wsStream.clientWs.terminate();
        }
      }
      return;
    }
    if (!wsStream.socket.destroyed) {
      try {
        if (!wsStream.opened) {
          wsStream.socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        }
      } catch {
        // ignore
      }
      wsStream.socket.destroy();
    }
  }
}
