import type { MemberQuotaSnapshot } from '../../shared/types.js';

export function quotaSnapshot(
  memberId: string,
  status: MemberQuotaSnapshot['status'],
  message?: string,
  provider: MemberQuotaSnapshot['provider'] = 'antigravity'
): MemberQuotaSnapshot {
  return { memberId, provider, status, groups: [], fetchedAt: new Date().toISOString(), ...(message ? { message } : {}) };
}
