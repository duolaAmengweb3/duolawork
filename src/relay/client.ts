import http from 'node:http';
import { WebSocket } from 'ws';
import {
  FRAME_TYPE,
  MAX_CHUNK_BYTES,
  decodeFrame,
  encodeFrame,
  normalizeWsCloseCode,
  rawDataToBuffer,
  sanitizeHttpHeaders
} from './protocol.js';

export type RelayStatusKind = 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface RelayConnectionState {
  status: RelayStatusKind;
  relayUrl: string;
  latencyMs: number | null;
  connectedAt: string | null;
  lastError: string;
  reconnectCount: number;
}

export interface RelayClientOptions {
  relayUrl: string;
  hostToken: string;
  targetPort: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  onStateChange?: (state: RelayConnectionState) => void;
  clock?: () => number;
}

interface UpstreamHttpStream {
  streamId: number;
  req: http.ClientRequest;
  res: http.IncomingMessage | null;
  done: boolean;
}

interface UpstreamWsStream {
  streamId: number;
  ws: WebSocket;
  opened: boolean;
}

export function buildRelayHostWsUrl(relayUrl: string): string {
  const url = new URL(relayUrl.trim());
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/_relay/host';
  url.search = '';
  url.hash = '';
  return url.toString();
}

export class RelayClient {
  private readonly relayUrl: string;
  private readonly hostWsUrl: string;
  private readonly hostToken: string;
  private readonly targetPort: number;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly onStateChange?: (state: RelayConnectionState) => void;
  private readonly clock: () => number;

  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastPongAt = 0;
  private retries = 0;
  private started = false;
  private stopping = false;

  private state: RelayConnectionState;
  private readonly httpStreams = new Map<number, UpstreamHttpStream>();
  private readonly wsStreams = new Map<number, UpstreamWsStream>();

  constructor(options: RelayClientOptions) {
    this.relayUrl = options.relayUrl.trim().replace(/\/+$/, '');
    this.hostWsUrl = buildRelayHostWsUrl(this.relayUrl);
    this.hostToken = options.hostToken.trim();
    this.targetPort = options.targetPort;
    this.pingIntervalMs = options.pingIntervalMs ?? 5000;
    this.pongTimeoutMs = options.pongTimeoutMs ?? 10_000;
    this.onStateChange = options.onStateChange;
    this.clock = options.clock ?? Date.now;
    this.state = {
      status: 'disabled',
      relayUrl: this.relayUrl,
      latencyMs: null,
      connectedAt: null,
      lastError: '',
      reconnectCount: 0
    };
  }

  public getState(): RelayConnectionState {
    return { ...this.state };
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.retries = 0;
    this.updateState({ status: 'connecting', lastError: '' });
    this.connect();
  }

  public reconnectNow(): void {
    if (!this.started || this.stopping) return;
    clearTimeout(this.reconnectTimer ?? undefined);
    this.reconnectTimer = null;
    this.retries = 0;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      this.cleanupConnection(old);
    }
    this.updateState({ status: 'reconnecting', lastError: '' });
    this.connect();
  }

  public stop(): void {
    this.stopping = true;
    this.started = false;
    clearTimeout(this.reconnectTimer ?? undefined);
    this.reconnectTimer = null;
    if (this.ws) {
      const active = this.ws;
      this.ws = null;
      this.cleanupConnection(active);
    }
    this.clearStreams();
    this.updateState({ status: 'disabled', latencyMs: null, connectedAt: null });
  }

  private updateState(patch: Partial<RelayConnectionState>): void {
    this.state = { ...this.state, ...patch };
    this.onStateChange?.({ ...this.state });
  }

  private connect(): void {
    if (this.stopping || !this.started) return;
    const ws = new WebSocket(this.hostWsUrl, {
      headers: { Authorization: `Bearer ${this.hostToken}` },
      handshakeTimeout: 10_000,
      maxPayload: 4 * 1024 * 1024
    });
    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws || this.stopping) return;
      this.retries = 0;
      this.lastPongAt = this.clock();
      this.updateState({
        status: 'connected',
        connectedAt: new Date(this.lastPongAt).toISOString(),
        lastError: ''
      });
      this.sendPing(ws);
      this.pingTimer = setInterval(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (this.clock() - this.lastPongAt > this.pongTimeoutMs) {
          ws.terminate();
          return;
        }
        this.sendPing(ws);
      }, this.pingIntervalMs);
      this.pingTimer.unref?.();
    });

    ws.on('message', raw => {
      if (this.ws !== ws) return;
      const frame = decodeFrame(raw);
      if (!frame) return;
      this.lastPongAt = this.clock();
      this.handleFrame(ws, frame);
    });

    ws.on('pong', () => {
      this.lastPongAt = this.clock();
    });

    ws.on('unexpected-response', (_req, res) => {
      const code = res?.statusCode || 0;
      const errMsg = code === 401 ? '中继密钥验证失败 (401)' : `中继握手失败 (HTTP ${code})`;
      this.updateState({ status: code === 401 ? 'error' : 'reconnecting', lastError: errMsg });
      ws.terminate();
    });

    ws.on('error', err => {
      if (this.ws !== ws || this.stopping) return;
      if (!this.state.lastError) {
        this.updateState({ status: 'reconnecting', lastError: err.message || '中继连接异常' });
      }
    });

    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.cleanupConnection(ws);
      this.clearStreams();
      if (this.stopping || !this.started) return;
      const nextStatus = this.state.status === 'error' ? 'error' : 'reconnecting';
      this.updateState({
        status: nextStatus,
        latencyMs: null,
        reconnectCount: this.state.reconnectCount + 1
      });
      this.scheduleReconnect();
    });
  }

  private sendPing(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const tsBuf = Buffer.allocUnsafe(8);
    tsBuf.writeDoubleBE(this.clock(), 0);
    ws.send(encodeFrame(FRAME_TYPE.PING, 0, tsBuf));
  }

  private scheduleReconnect(): void {
    if (this.stopping || !this.started) return;
    clearTimeout(this.reconnectTimer ?? undefined);
    const baseDelay = this.state.status === 'error' ? 10_000 : Math.min(5000, 250 * 2 ** Math.min(this.retries++, 5));
    const jitter = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, jitter);
    this.reconnectTimer.unref?.();
  }

  private cleanupConnection(ws: WebSocket): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
  }

  private clearStreams(): void {
    for (const stream of this.httpStreams.values()) {
      stream.done = true;
      stream.req.destroy();
      stream.res?.destroy();
    }
    this.httpStreams.clear();

    for (const wsStream of this.wsStreams.values()) {
      try {
        wsStream.ws.terminate();
      } catch {
        // ignore
      }
    }
    this.wsStreams.clear();
  }

  private handleFrame(ws: WebSocket, frame: { type: number; streamId: number; payload: Buffer }): void {
    if (frame.type === FRAME_TYPE.PING) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encodeFrame(FRAME_TYPE.PONG, 0, frame.payload));
      }
      return;
    }
    if (frame.type === FRAME_TYPE.PONG) {
      if (frame.payload.length >= 8) {
        const sent = frame.payload.readDoubleBE(0);
        const rtt = Math.max(1, Math.round(this.clock() - sent));
        if (rtt >= 0 && rtt < 60_000) {
          this.updateState({ latencyMs: rtt });
        }
      }
      return;
    }

    if (frame.type === FRAME_TYPE.HTTP_REQ_HEAD) {
      this.startHttpStream(ws, frame.streamId, frame.payload);
      return;
    }
    if (frame.type === FRAME_TYPE.HTTP_REQ_DATA) {
      const stream = this.httpStreams.get(frame.streamId);
      if (stream && !stream.done) {
        stream.req.write(frame.payload);
      }
      return;
    }
    if (frame.type === FRAME_TYPE.HTTP_REQ_END) {
      const stream = this.httpStreams.get(frame.streamId);
      if (stream && !stream.done) {
        stream.req.end();
      }
      return;
    }
    if (frame.type === FRAME_TYPE.STREAM_RESET) {
      const httpStream = this.httpStreams.get(frame.streamId);
      if (httpStream) {
        httpStream.done = true;
        this.httpStreams.delete(frame.streamId);
        httpStream.req.destroy();
        httpStream.res?.destroy();
        return;
      }
      const wsStream = this.wsStreams.get(frame.streamId);
      if (wsStream) {
        this.wsStreams.delete(frame.streamId);
        wsStream.ws.terminate();
      }
      return;
    }

    if (frame.type === FRAME_TYPE.WS_OPEN) {
      this.startWsStream(ws, frame.streamId, frame.payload);
      return;
    }
    const wsStream = this.wsStreams.get(frame.streamId);
    if (!wsStream) return;
    if (frame.type === FRAME_TYPE.WS_DATA_TEXT || frame.type === FRAME_TYPE.WS_DATA_BIN) {
      if (wsStream.ws.readyState === WebSocket.OPEN) {
        if (frame.type === FRAME_TYPE.WS_DATA_BIN) {
          wsStream.ws.send(frame.payload, { binary: true });
        } else {
          wsStream.ws.send(frame.payload.toString('utf8'), { binary: false });
        }
      }
      return;
    }
    if (frame.type === FRAME_TYPE.WS_CLOSE) {
      this.wsStreams.delete(frame.streamId);
      let code: number | undefined;
      let reason = '';
      try {
        const parsed = JSON.parse(frame.payload.toString('utf8')) as { code?: number; reason?: string };
        code = normalizeWsCloseCode(parsed.code);
        reason = typeof parsed.reason === 'string' ? parsed.reason : '';
      } catch {
        // ignore
      }
      if (wsStream.ws.readyState === WebSocket.OPEN || wsStream.ws.readyState === WebSocket.CONNECTING) {
        try {
          if (code !== undefined) wsStream.ws.close(code, reason);
          else wsStream.ws.close();
        } catch {
          wsStream.ws.terminate();
        }
      }
    }
  }

  private startHttpStream(ws: WebSocket, streamId: number, payload: Buffer): void {
    let meta: { method?: string; url?: string; headers?: Record<string, string | string[]> };
    try {
      meta = JSON.parse(payload.toString('utf8'));
    } catch {
      ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
      return;
    }

    const req = http.request({
      host: '127.0.0.1',
      port: this.targetPort,
      method: meta.method || 'GET',
      path: meta.url || '/',
      headers: sanitizeHttpHeaders(meta.headers || {})
    });

    const stream: UpstreamHttpStream = { streamId, req, res: null, done: false };
    this.httpStreams.set(streamId, stream);

    const resetUpstream = () => {
      if (stream.done) return;
      stream.done = true;
      this.httpStreams.delete(streamId);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
      }
    };

    req.on('response', res => {
      if (stream.done) {
        res.destroy();
        return;
      }
      stream.res = res;
      if (ws.readyState !== WebSocket.OPEN) {
        resetUpstream();
        return;
      }
      ws.send(
        encodeFrame(
          FRAME_TYPE.HTTP_RES_HEAD,
          streamId,
          JSON.stringify({
            statusCode: res.statusCode || 200,
            headers: sanitizeHttpHeaders(res.headers)
          })
        )
      );
      res.on('data', (rawChunk: Buffer) => {
        if (stream.done || ws.readyState !== WebSocket.OPEN) return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        for (let off = 0; off < chunk.length; off += MAX_CHUNK_BYTES) {
          ws.send(
            encodeFrame(FRAME_TYPE.HTTP_RES_DATA, streamId, chunk.subarray(off, Math.min(chunk.length, off + MAX_CHUNK_BYTES)))
          );
        }
      });
      res.on('end', () => {
        if (stream.done) return;
        stream.done = true;
        this.httpStreams.delete(streamId);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeFrame(FRAME_TYPE.HTTP_RES_END, streamId));
        }
      });
      res.on('error', resetUpstream);
    });

    req.on('error', resetUpstream);
  }

  private startWsStream(ws: WebSocket, streamId: number, payload: Buffer): void {
    let meta: { url?: string; headers?: Record<string, string | string[]> };
    try {
      meta = JSON.parse(payload.toString('utf8'));
    } catch {
      ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
      return;
    }

    const headers = sanitizeHttpHeaders(meta.headers || {});
    delete headers['sec-websocket-key'];
    delete headers['sec-websocket-version'];
    delete headers['sec-websocket-extensions'];

    const upstreamWs = new WebSocket(`ws://127.0.0.1:${this.targetPort}${meta.url || '/'}`, {
      headers,
      maxPayload: 40 * 1024 * 1024
    });
    const wsStream: UpstreamWsStream = { streamId, ws: upstreamWs, opened: false };
    this.wsStreams.set(streamId, wsStream);

    upstreamWs.on('open', () => {
      if (this.wsStreams.get(streamId) !== wsStream) return;
      wsStream.opened = true;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encodeFrame(FRAME_TYPE.WS_OPEN_OK, streamId));
      }
    });

    upstreamWs.on('message', (data, isBinary) => {
      if (!wsStream.opened || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        encodeFrame(
          isBinary ? FRAME_TYPE.WS_DATA_BIN : FRAME_TYPE.WS_DATA_TEXT,
          streamId,
          rawDataToBuffer(data)
        )
      );
    });

    upstreamWs.on('close', (code, reason) => {
      this.wsStreams.delete(streamId);
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!wsStream.opened) {
        ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
        return;
      }
      ws.send(
        encodeFrame(
          FRAME_TYPE.WS_CLOSE,
          streamId,
          JSON.stringify({
            code: normalizeWsCloseCode(code) ?? 1000,
            reason: reason ? reason.toString('utf8') : ''
          })
        )
      );
    });

    upstreamWs.on('error', () => {
      this.wsStreams.delete(streamId);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encodeFrame(FRAME_TYPE.STREAM_RESET, streamId));
      }
    });
  }
}
