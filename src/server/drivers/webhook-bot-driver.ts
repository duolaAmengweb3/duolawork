import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DispatchAttemptRecord, MemberRecord } from '../../shared/types.js';
import type { DuolaWorkDatabase } from '../db.js';
import {
  EMPTY_TURN_REPLY,
  emptyUnobservableUsage,
  redactSecrets,
  type AgentDriver,
  type EnsuredSession,
  type ReconcileResult,
  type SessionBindingInput,
  type TurnDispatchInput,
  type TurnExecutionResult,
  type TurnStreamEvent
} from './types.js';

interface WebhookWaiter {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
}

interface WebhookReceipt {
  member_id: string;
  token_hash: string;
  expires_at: number;
  status: 'pending' | 'completed' | 'failed' | 'canceled';
  text: string | null;
  error: string | null;
}

/**
 * WebhookBotDriver for fixed-window bots (e.g. Grok Routine / Webhook Bots):
 * - Explicitly models `supportsIsolatedSessions = false, maxConcurrentRuns = 1` (enforced by DriverRegistry queue).
 * - Wraps every prompt with an explicit stateless boundary header `[独立任务单元 attempt=<id>]` so fixed-window bots
 *   do not confuse adjacent tasks.
 * - Issues a single-use cryptographic `callbackToken` per attempt; duplicate callbacks are idempotent (200 no-op),
 *   forged tokens are rejected with 403!
 */
export class WebhookBotDriver implements AgentDriver {
  public readonly kind = 'webhook-bot' as const;
  private readonly waiters = new Map<string, WebhookWaiter>();
  private readonly hmacKey: Buffer;

  constructor(private readonly db: DuolaWorkDatabase) {
    this.hmacKey = this.db.inTransaction(() => {
      const saved = this.db.getSetting<string>('webhook_callback_hmac_key', '');
      if (saved) return Buffer.from(saved, 'hex');
      const key = randomBytes(32);
      this.db.setSetting('webhook_callback_hmac_key', key.toString('hex'));
      return key;
    });
  }

  private receipt(attemptId: string): WebhookReceipt | undefined {
    return this.db.sqlite.prepare('SELECT * FROM v2_webhook_receipts WHERE attempt_id = ?')
      .get(attemptId) as WebhookReceipt | undefined;
  }

  private terminate(attemptId: string, status: 'failed' | 'canceled', error: string): boolean {
    const updated = this.db.sqlite.prepare(`
      UPDATE v2_webhook_receipts SET status = ?, error = ? WHERE attempt_id = ? AND status = 'pending'
    `).run(status, redactSecrets(error), attemptId);
    if (updated.changes) this.waiters.get(attemptId)?.reject(new Error(error));
    return Boolean(updated.changes);
  }

  public async close(): Promise<void> {
    for (const waiter of this.waiters.values()) waiter.reject(new Error('SHUTDOWN'));
  }

  private hashToken(token: string): string {
    return createHmac('sha256', this.hmacKey).update(token).digest('hex');
  }

  public async checkHealth(member: MemberRecord): Promise<{ status: MemberRecord['status']; message: string }> {
    const webhookUrl = typeof member.config.webhookUrl === 'string' ? member.config.webhookUrl : null;
    return {
      status: 'ready',
      message: webhookUrl
        ? 'Webhook Bot 已配置（固定窗口串行保护已开启）'
        : '固定窗口 Bot 待回调模式就绪（并发上限=1）'
    };
  }

  public async ensureSession(input: SessionBindingInput): Promise<EnsuredSession> {
    // Fixed-window bots do not fabricate fake isolated session IDs!
    return {
      nativeSessionId: `fixed-bot:${input.member.id}`,
      resumed: Boolean(input.existingNativeSessionId)
    };
  }

  public async runTurn(
    input: TurnDispatchInput,
    onEvent?: (ev: TurnStreamEvent) => void
  ): Promise<TurnExecutionResult> {
    const rawToken = 'dw2_cb_' + randomBytes(20).toString('hex');
    const timeoutMs = input.timeoutMs ?? 120_000;
    const expiresAt = Date.now() + timeoutMs;
    this.db.sqlite.prepare('DELETE FROM v2_webhook_receipts WHERE expires_at < ?').run(Date.now() - 86400_000);
    const inserted = this.db.sqlite.prepare(`
      INSERT INTO v2_webhook_receipts (attempt_id, member_id, token_hash, expires_at, status)
      VALUES (?, ?, ?, ?, 'pending') ON CONFLICT(attempt_id) DO NOTHING
    `).run(input.attemptId, input.member.id, this.hashToken(rawToken), expiresAt);
    const receipt = this.receipt(input.attemptId)!;
    if (receipt.member_id !== input.member.id || this.waiters.has(input.attemptId)) throw new Error('Webhook 回合已在处理');
    if (receipt.status === 'completed') {
      return { text: receipt.text!, nativeSessionId: input.nativeSessionId, nativeTurnId: input.attemptId,
        providerUsage: emptyUnobservableUsage() };
    }
    if (receipt.status !== 'pending') throw new Error(receipt.error || 'Webhook 回执已结束');

    const isolatedPrompt =
      `[独立任务单元 · 请勿引用此前无关对话 | attempt=${input.attemptId} | scope=${input.scopeKey}]\n` +
      input.prompt;

    let resolveFn!: (text: string) => void;
    let rejectFn!: (err: Error) => void;
    const waitPromise = new Promise<string>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });
    void waitPromise.catch(() => {});
    this.waiters.set(input.attemptId, { resolve: resolveFn, reject: rejectFn });

    onEvent?.({
      kind: 'dispatched_meta',
      bridgeMeta: { callbackAttemptId: input.attemptId, statelessWrapped: true }
    });
    onEvent?.({ kind: 'started' });

    const timer = setTimeout(() => this.terminate(input.attemptId, 'failed', 'Webhook Bot 等待回调超时'),
      Math.max(0, receipt.expires_at - Date.now()));

    try {
      const webhookUrl = typeof input.member.config.webhookUrl === 'string' ? input.member.config.webhookUrl : null;
      if (inserted.changes && webhookUrl) {
        void fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
          body: JSON.stringify({
            attemptId: input.attemptId,
            memberId: input.member.id,
            callbackToken: rawToken,
            prompt: isolatedPrompt
          })
        }).then(res => {
          if (!res.ok) this.terminate(input.attemptId, 'failed', `Webhook POST failed (${res.status})`);
        }).catch(() => {
          // A lost POST response does not prove that the receiver missed it.
          // The original callback can still settle the durable receipt.
        });
      } else if (inserted.changes && typeof input.member.config.localSimulator === 'function') {
        // Deterministic test hook for webhook callback verification
        const sim = input.member.config.localSimulator as (payload: {
          attemptId: string;
          callbackToken: string;
          prompt: string;
        }) => void | Promise<void>;
        void Promise.resolve(
          sim({ attemptId: input.attemptId, callbackToken: rawToken, prompt: isolatedPrompt })
        ).catch((err: Error) => this.terminate(input.attemptId, 'failed', err.message));
      }

      onEvent?.({ kind: 'activity', phase: 'waiting_reply' });
      const text = await waitPromise;
      return {
        text,
        nativeSessionId: input.nativeSessionId,
        nativeTurnId: input.attemptId,
        providerUsage: emptyUnobservableUsage()
      };
    } catch (err) {
      throw new Error(redactSecrets((err as Error).message));
    } finally {
      clearTimeout(timer);
      this.waiters.delete(input.attemptId);
    }
  }

  /**
   * Handles incoming POST `/api/v2/webhooks/callback`
   */
  public receiveCallback(input: {
    attemptId: string;
    callbackToken: string;
    text?: string;
    error?: string;
  }): { status: 'accepted' | 'duplicate_noop'; httpStatus: 200 } {
    const entry = this.receipt(input.attemptId);
    if (!entry) {
      const err = new Error('未知或已过期的回调 attemptId') as Error & { statusCode?: number };
      err.statusCode = 403;
      throw err;
    }

    const candidateHash = this.hashToken(input.callbackToken || '');
    const a = Buffer.from(candidateHash, 'utf8');
    const b = Buffer.from(entry.token_hash, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      const err = new Error('Webhook callbackToken 签名校验失败') as Error & { statusCode?: number };
      err.statusCode = 403;
      throw err;
    }

    if (entry.status !== 'pending') return { status: 'duplicate_noop', httpStatus: 200 };
    if (entry.expires_at <= Date.now()) {
      this.terminate(input.attemptId, 'failed', 'Webhook Bot 等待回调超时');
      throw Object.assign(new Error('Webhook 回调已过期'), { statusCode: 403 });
    }
    const text = String(input.text ?? '').trim();
    const error = input.error ? redactSecrets(input.error) : text ? null : EMPTY_TURN_REPLY;
    const updated = this.db.sqlite.prepare(`
      UPDATE v2_webhook_receipts SET status = ?, text = ?, error = ? WHERE attempt_id = ? AND status = 'pending'
    `).run(error ? 'failed' : 'completed', error ? null : text, error, input.attemptId);
    if (!updated.changes) return { status: 'duplicate_noop', httpStatus: 200 };
    const waiter = this.waiters.get(input.attemptId);
    if (error) waiter?.reject(new Error(error));
    else waiter?.resolve(text);
    return { status: 'accepted', httpStatus: 200 };
  }

  public async reconcileAttempt(
    member: MemberRecord,
    attempt: DispatchAttemptRecord
  ): Promise<ReconcileResult> {
    const cached = this.receipt(attempt.id);
    if (!cached || cached.member_id !== member.id) return { state: 'not_found' };
    if (cached.status === 'completed') {
      return {
        state: 'completed',
        text: cached.text!,
        nativeSessionId: attempt.nativeSessionId,
        nativeTurnId: attempt.id,
        providerUsage: emptyUnobservableUsage()
      };
    }
    if (cached.status === 'pending') {
      if (cached.expires_at > Date.now()) return { state: 'still_running', waitingForReceipt: true };
      this.terminate(attempt.id, 'failed', 'Webhook Bot 等待回调超时');
      return { state: 'failed', errorMessage: 'Webhook Bot 等待回调超时' };
    }
    return { state: 'failed', errorMessage: cached.error ?? undefined };
  }

  public async abortTurn(member: MemberRecord, attempt: DispatchAttemptRecord): Promise<boolean> {
    return this.receipt(attempt.id)?.member_id === member.id &&
      this.terminate(attempt.id, 'canceled', 'Webhook 任务已取消');
  }
}
