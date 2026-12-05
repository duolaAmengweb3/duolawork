interface EventFrame { type: string; data: string; id: string }

export type SseDisconnectReason = 'network' | 'host_offline';

export class SseParser {
  private remaining = '';
  private data: string[] = [];
  private event = '';
  private eventId: string;
  lastId: string;

  constructor(initialId: string, private readonly emit: (frame: EventFrame) => void, private readonly retry: (ms: number) => void) {
    this.eventId = this.lastId = initialId;
  }

  push(chunk: string) {
    this.remaining += chunk;
    let offset = 0;
    for (let i = 0; i < this.remaining.length; i++) {
      const char = this.remaining[i];
      if (char !== '\n' && char !== '\r') continue;
      if (char === '\r' && i === this.remaining.length - 1) break;
      this.line(this.remaining.slice(offset, i));
      if (char === '\r' && this.remaining[i + 1] === '\n') i++;
      offset = i + 1;
    }
    this.remaining = this.remaining.slice(offset);
  }

  private line(line: string) {
    if (!line) {
      this.lastId = this.eventId;
      if (this.data.length) this.emit({ type: this.event || 'message', data: this.data.join('\n'), id: this.lastId });
      this.data = [];
      this.event = '';
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') this.data.push(value);
    else if (field === 'event') this.event = value;
    else if (field === 'id' && !value.includes('\0')) this.eventId = value;
    else if (field === 'retry' && /^\d+$/.test(value)) this.retry(Number(value));
  }
}

export function makeEventSource(
  request: (url: string, init?: RequestInit) => Promise<Response>,
  revoked: () => void,
  connectionChanged: (online: boolean, reason?: SseDisconnectReason) => void
) {
  const streams = new Set<WorkbenchEventSource>();

  class WorkbenchEventSource extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    readonly withCredentials = false;
    readyState = this.CONNECTING;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onopen: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    private controller?: AbortController;
    private timer?: ReturnType<typeof setTimeout>;
    private lastId = '';
    private failures = 0;
    private retryMs = 500;
    private hadConnected = false;
    private needsFullRefresh = false;

    constructor(readonly url: string) {
      super();
      streams.add(this);
      this.resume();
    }

    pause() {
      clearTimeout(this.timer);
      this.controller?.abort();
      if (this.readyState !== this.CLOSED) this.readyState = this.CONNECTING;
    }

    resume(refresh = false) {
      if (this.readyState === this.CLOSED) return;
      this.pause();
      this.failures = 0;
      void this.connect(refresh);
    }

    close() {
      this.pause();
      this.readyState = this.CLOSED;
      streams.delete(this);
    }

    private emit(event: Event) {
      this.dispatchEvent(event);
      if (event.type === 'message') this.onmessage?.(event as MessageEvent);
      if (event.type === 'error') this.onerror?.(event);
      if (event.type === 'open') this.onopen?.(event);
    }

    private async connect(refresh = false) {
      this.controller = new AbortController();
      const controller = this.controller;
      const headers = new Headers({ Accept: 'text/event-stream' });
      if (this.lastId) headers.set('Last-Event-ID', this.lastId);
      let dropReason: SseDisconnectReason = 'network';
      let timeout = setTimeout(() => controller.abort('network_timeout'), 12_000);
      try {
        const response = await request(this.url, { headers, signal: controller.signal });
        clearTimeout(timeout);
        if (controller.signal.aborted) return;
        if (response.status === 401) {
          this.close();
          revoked();
          return;
        }
        if (response.status === 503) {
          dropReason = 'host_offline';
          throw new Error('Workbench offline');
        }
        if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
          throw new Error('SSE unavailable');
        }
        const shouldRefresh = refresh || this.needsFullRefresh;
        this.hadConnected = true;
        this.needsFullRefresh = false;
        this.readyState = this.OPEN;
        connectionChanged(true);
        this.emit(new Event('open'));
        if (shouldRefresh) this.emit(new MessageEvent('message', { data: '{"type":"sync.full_refresh"}' }));
        const parser = new SseParser(this.lastId, frame => {
          if (controller.signal.aborted) return;
          let revokedMessage = frame.type === 'auth.revoked';
          if (frame.type === 'message' && frame.data.includes('auth.revoked')) {
            try { revokedMessage = JSON.parse(frame.data).type === 'auth.revoked'; } catch { /* SSE can contain plain text. */ }
          }
          if (revokedMessage) { this.close(); revoked(); return; }
          this.emit(new MessageEvent(frame.type, { data: frame.data, lastEventId: frame.id }));
        }, ms => { this.retryMs = Math.max(300, Math.min(20_000, ms)); });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        try {
          while (!controller.signal.aborted) {
            timeout = setTimeout(() => controller.abort('network_timeout'), 22_000);
            const { done, value } = await reader.read();
            clearTimeout(timeout);
            if (done) break;
            this.failures = 0;
            parser.push(decoder.decode(value, { stream: true }));
            this.lastId = parser.lastId;
          }
        } finally { reader.releaseLock(); }
      } catch {
        if (this.hadConnected) this.needsFullRefresh = true;
      } finally { clearTimeout(timeout); }
      if (this.controller !== controller || (controller.signal.aborted && controller.signal.reason !== 'network_timeout') || this.readyState === this.CLOSED) return;
      this.readyState = this.CONNECTING;
      this.emit(new Event('error'));
      connectionChanged(false, dropReason);
      this.failures = Math.min(this.failures + 1, 6);
      const baseDelay = Math.min(5_000, this.retryMs * 2 ** (this.failures - 1));
      const jitter = Math.round(baseDelay * (0.85 + Math.random() * 0.3));
      this.timer = setTimeout(() => void this.connect(refresh), Math.min(5_000, jitter));
    }
  }

  return {
    EventSource: WorkbenchEventSource,
    start: () => streams.forEach(stream => stream.resume(true)),
    pause: () => streams.forEach(stream => stream.pause()),
    close: () => streams.forEach(stream => stream.close())
  };
}
