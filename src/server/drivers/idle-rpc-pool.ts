import type { JsonRpcStdioClient } from './jsonrpc-stdio.js';

export class IdleRpcPool<T extends { rpc: JsonRpcStdioClient }> {
  private readonly idle = new Map<string, { client: T; timer: NodeJS.Timeout }>();
  private closed = false;

  constructor(private readonly idleMs = 90_000, private readonly limit = 6) {}

  take(key: string): T | undefined {
    const entry = this.idle.get(key);
    if (!entry) return undefined;
    this.idle.delete(key);
    clearTimeout(entry.timer);
    return entry.client.rpc.isClosed ? undefined : entry.client;
  }

  put(key: string, client: T) {
    if (client.rpc.isClosed) return;
    if (this.closed) {
      void client.rpc.stop();
      return;
    }
    const prior = this.take(key);
    if (prior && prior.rpc !== client.rpc) void prior.rpc.stop();
    if (this.idle.size >= this.limit) {
      const oldest = this.idle.keys().next().value;
      if (oldest !== undefined) void this.take(oldest)?.rpc.stop();
    }
    const timer = setTimeout(() => void this.take(key)?.rpc.stop(), this.idleMs);
    timer.unref();
    this.idle.set(key, { client, timer });
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.idle.keys()].map(key => this.take(key)?.rpc.stop()));
  }
}
