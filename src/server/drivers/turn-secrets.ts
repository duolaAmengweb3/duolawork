import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets, type DynamicToolDefinition, type TurnStreamEvent } from './types.js';
import type { TurnApprovalRequest } from '../../shared/types.js';

export const SECRET_REQUEST_TOOL: DynamicToolDefinition = {
  name: 'user_secret_request',
  description: 'Ask the user for a private value for this turn. Never echo it or read it into tool output.',
  inputSchema: { type: 'object', required: ['label', 'reason'], properties: {
    label: { type: 'string' }, reason: { type: 'string' }, fieldName: { type: 'string' }
  } }
};

/** One turn, one executor. Never travels through the replayable tool queue. */
export class TurnSecretFiles {
  private readonly dirs = new Set<string>();
  private readonly values = new Set<string>();
  private closed = false;

  async request(args: Record<string, unknown>, ask: (request: TurnApprovalRequest) => Promise<string | null>) {
    const value = await ask({
      kind: 'secret', title: this.redact(redactSecrets(String(args.label || '私密输入'), 150)),
      summary: this.redact(redactSecrets(String(args.reason || ''), 1000)), options: []
    });
    if (value === null || this.closed) throw new Error('私密输入已取消');
    this.values.add(value);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-turn-secret-'));
    try {
      const file = path.join(directory, 'value');
      await fs.writeFile(file, value, { mode: 0o600, flag: 'wx' });
      if (this.closed) throw new Error('私密输入已结束');
      this.dirs.add(directory);
      return { file, note: 'Pass the file to the authorized command as input. Do not print or open it in a tool that returns its contents.' };
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  redact(text: string) {
    let safe = text;
    for (const value of this.values) {
      for (const variant of new Set([value, value.trim(), JSON.stringify(value).slice(1, -1)])) {
        if (variant) safe = safe.replaceAll(variant, '[REDACTED]');
      }
    }
    return safe;
  }

  event(event: TurnStreamEvent): TurnStreamEvent {
    if (!this.values.size) return event;
    // Streaming fragments can split a value anywhere. Publish the redacted final response instead.
    if (event.kind === 'delta') return { kind: 'progress' };
    if (event.kind === 'tool') return { ...event, toolName: event.toolName && this.redact(event.toolName),
      toolSummary: event.toolSummary && this.redact(event.toolSummary) };
    return event;
  }

  args(input: Record<string, unknown>) {
    if (!this.values.size) return input;
    return JSON.parse(JSON.stringify(input, (_, value) => typeof value === 'string' ? this.redact(value) : value));
  }

  async close() {
    this.closed = true;
    const dirs = [...this.dirs];
    this.dirs.clear();
    try {
      await Promise.all(dirs.map(directory => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })));
    } finally {
      this.values.clear();
    }
  }
}
