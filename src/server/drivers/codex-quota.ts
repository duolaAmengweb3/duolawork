import type { MemberQuotaBucket, MemberQuotaGroup, MemberQuotaSnapshot } from '../../shared/types.js';
import { quotaSnapshot } from './member-quota.js';

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function parseBucket(id: string, raw: unknown): MemberQuotaBucket | null {
  const { usedPercent, windowDurationMins: minutes, resetsAt } = record(raw);
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return null;

  let window: string | null = null;
  if (typeof minutes === 'number' && Number.isSafeInteger(minutes) && minutes > 0) {
    if (minutes === 10080) window = 'weekly';
    else if (minutes % 1440 === 0) window = `${minutes / 1440}d`;
    else if (minutes % 60 === 0) window = `${minutes / 60}h`;
    else window = `${minutes}m`;
  }
  const reset = typeof resetsAt === 'number' && resetsAt > 0
    ? new Date(resetsAt < 1e12 ? resetsAt * 1000 : resetsAt) : null;
  return {
    id, name: window ?? (id === 'primary' ? 'Primary' : 'Secondary'), window,
    remainingFraction: Math.max(0, Math.min(1, (100 - usedPercent) / 100)),
    remainingAmount: null,
    resetTime: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null
  };
}

export function parseCodexRateLimitsQuota(
  raw: unknown,
  meta: { memberId?: string; fetchedAt?: string; accountType?: string; error?: string } = {}
): MemberQuotaSnapshot {
  const base = quotaSnapshot(meta.memberId ?? '', 'unavailable', undefined, 'codex');
  if (meta.fetchedAt) base.fetchedAt = meta.fetchedAt;
  if (meta.accountType === 'apiKey' || /\bapi[- ]?key\b/i.test(meta.error ?? '')) {
    return { ...base, status: 'unsupported' };
  }
  if (meta.error) {
    return /auth[_ -]?required|unauthenticated|unauthorized|authentication required|not (?:logged|signed) in|(?:sign|log)[ -]?in|requires? (?:a )?chatgpt|\b401\b/i.test(meta.error)
      ? { ...base, status: 'auth_required' } : base;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  const result = record(raw);
  const top = record(result.rateLimits);
  const limits = record(result.rateLimitsByLimitId);
  const groups: MemberQuotaGroup[] = [];
  const seen = new Set<string>();
  const entries = [['codex', limits.codex], ['codex', top], ...Object.entries(limits)] as const;
  for (const [fallbackId, entry] of entries) {
    const limit = record(entry);
    const id = text(limit.limitId) || fallbackId;
    if (seen.has(id)) continue;
    const buckets = [parseBucket('primary', limit.primary), parseBucket('secondary', limit.secondary)]
      .filter(bucket => bucket !== null);
    if (!buckets.length) continue;
    seen.add(id);
    groups.push({ name: text(limit.limitName) || (id === 'codex' ? 'Codex' : id), buckets });
  }
  if (!groups.length) return { ...base, status: 'unsupported' };

  const credits = record(record(limits.codex).credits ?? top.credits);
  const balance = typeof credits.balance === 'number' ? credits.balance : text(credits.balance) ? Number(credits.balance) : NaN;
  return {
    ...base, status: 'ok', groups,
    remainingCredits: credits.hasCredits === true && credits.unlimited !== true && Number.isFinite(balance) && balance >= 0
      ? balance : null
  };
}
