import { useCallback, useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { isAgyQuotaSupported, type MemberQuotaBucket, type MemberQuotaGroup, type MemberQuotaSnapshot, type MemberRecord } from '../shared/types.js';
import { useI18n, type Locale } from './lib/i18n.js';
import { useViewCache, useViewData } from './view-cache.js';

export function useQuotaData<T>(path: string, enabled = true) {
  const cache = useViewCache();
  const { data, read } = useViewData<T>(path, 0, enabled);
  const refresh = useCallback(async () => {
    if (!enabled) return;
    cache.invalidate(path);
    const updated = await cache.json<T>(path + '?refresh=1', 0);
    cache.put(path, updated);
    return updated;
  }, [cache, path, enabled]);
  return { data, read, refresh };
}

export function quotaResetCountdown(resetTime: string | null, locale: Locale, now = Date.now()): string {
  if (!resetTime || !Number.isFinite(Date.parse(resetTime))) return '';
  const minutes = Math.ceil((Date.parse(resetTime) - now) / 60_000);
  if (minutes <= 0) return locale === 'en' ? 'Reset due' : '已到重置时间';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (locale === 'en') {
    const duration = days ? `${days}d${hours ? ` ${hours}h` : ''}`
      : hours ? `${hours}h${rest ? ` ${rest}m` : ''}` : `${rest}m`;
    return `Resets in ${duration}`;
  }
  const duration = days ? `${days}天${hours ? `${hours}小时` : ''}`
    : hours ? `${hours}小时${rest ? `${rest}分钟` : ''}` : `${rest}分钟`;
  return `${duration}后重置`;
}

function quotaWindow(bucket: MemberQuotaBucket, locale: Locale, compact = false) {
  const fiveHours = bucket.window === '5h' || /5h|five.hour/i.test(bucket.id);
  if (fiveHours) return compact ? '5h' : locale === 'en' ? '5 hours' : '5 小时';
  if (bucket.window === 'weekly' || bucket.id.includes('weekly')) {
    return locale === 'en' ? 'Week' : compact ? '周' : '本周';
  }
  return bucket.name;
}

function quotaValue(bucket: MemberQuotaBucket, locale: Locale) {
  return bucket.remainingFraction === null
    ? bucket.remainingAmount?.toLocaleString(locale) ?? '—' : `${Math.round(bucket.remainingFraction * 100)}%`;
}

function quotaTone(fraction: number | null) {
  return fraction === null ? 'normal' : fraction <= 0.2 ? 'low' : fraction <= 0.4 ? 'warning' : 'normal';
}

function quotaGroups(groups: MemberQuotaGroup[]) {
  return [...groups].sort((a, b) => Number(/^Gemini/i.test(b.name)) - Number(/^Gemini/i.test(a.name)));
}

function orderedBuckets(buckets: MemberQuotaBucket[]) {
  return [...buckets].sort((a, b) => Number(b.window === '5h') - Number(a.window === '5h'));
}

function exactReset(resetTime: string | null, locale: Locale) {
  return resetTime ? new Date(resetTime).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN') : '';
}

function QuotaGroup({ group, showName }: { group: MemberQuotaGroup; showName?: boolean }) {
  const { locale, L } = useI18n();
  return (
    <div className="quota-group" title={group.description}>
      {showName && <span className="quota-group-name">{group.name}</span>}
      {orderedBuckets(group.buckets).map(bucket => {
        const label = quotaWindow(bucket, locale);
        const ratio = bucket.remainingFraction;
        const percent = ratio === null ? null : Math.round(ratio * 100);
        return (
          <div className="quota-bucket" key={bucket.id} data-tone={quotaTone(ratio)}>
            <div className="quota-bucket-line">
              <span className="truncate" title={bucket.name}>{label}</span>
              <strong className="quota-value">{quotaValue(bucket, locale)}</strong>
            </div>
            {percent !== null && (
              <div className="quota-track" role="meter" aria-label={`${group.name} · ${label}`}
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                <span style={{ width: `${ratio! * 100}%` }} />
              </div>
            )}
            {bucket.resetTime && (
              <span className="quota-reset" title={L('重置时间', 'Resets') + ' ' + exactReset(bucket.resetTime, locale)}>
                {quotaResetCountdown(bucket.resetTime, locale)}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function MemberQuotaDetails({ quota }: { quota?: MemberQuotaSnapshot }) {
  const { L } = useI18n();
  const [otherOpen, setOtherOpen] = useState(false);
  if (!quota || quota.status === 'unsupported') return null;
  if (quota.status !== 'ok') {
    const message = quota.status === 'auth_required' ? L('账号未登录', 'Account not signed in')
      : quota.message === 'node_update_required' ? L('更新节点后可查看额度', 'Update node to view quota')
      : quota.message === 'node_offline' ? L('节点离线，额度暂不可用', 'Node offline; quota unavailable')
      : L('额度暂不可用', 'Quota unavailable');
    return <p className="quota-message" data-testid="member-quota">{message}</p>;
  }
  const [primary, ...other] = quotaGroups(quota.groups);
  if (!primary) return null;
  return (
    <section className="member-quota" data-testid="member-quota" aria-label={L('Antigravity 剩余额度', 'Antigravity quota remaining')}>
      <div className="quota-bucket-line">
        <span className="quota-heading">{L('账号剩余额度', 'Account quota')}</span>
        {Number(quota.remainingCredits) > 0 && (
          <span className="quota-reset">{L(`${quota.remainingCredits} 点数`, `${quota.remainingCredits} credits`)}</span>
        )}
      </div>
      <QuotaGroup group={primary} showName={other.length > 0} />
      {other.length > 0 && (
        <div className="quota-other-groups">
          <button type="button" className="quota-other-toggle" aria-expanded={otherOpen}
            onClick={() => setOtherOpen(open => !open)}>
            <ChevronRight size={11} aria-hidden="true" />
            {L('其他模型额度', 'Other model quotas')}
          </button>
          {otherOpen && other.map(group => <QuotaGroup key={group.name} group={group} showName />)}
        </div>
      )}
    </section>
  );
}

export function ComposerQuota({ member, revision }: { member?: MemberRecord | null; revision?: string }) {
  const { L, locale } = useI18n();
  const supported = isAgyQuotaSupported(member);
  const { data, read, refresh } = useQuotaData<{ quota: MemberQuotaSnapshot | null }>(
    `/api/v2/members/${encodeURIComponent(member?.id ?? '')}/quota`, supported
  );
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => { void read().catch(() => {}); }, [read, revision]);
  const quota = data?.quota;
  if (quota?.status !== 'ok') return null;
  const [primary] = quotaGroups(quota.groups);
  if (!primary) return null;
  const buckets = orderedBuckets(primary.buckets);
  const fractional = buckets.filter(bucket => bucket.remainingFraction !== null);
  const highlighted = fractional.filter(bucket => ['weekly', '5h'].includes(bucket.window ?? ''));
  const compact = highlighted.length ? highlighted.slice(0, 2) : buckets.slice(0, 2);
  const label = compact.map(bucket => `${quotaWindow(bucket, locale, true)} ${quotaValue(bucket, locale)}`).join(' · ');
  const title = quotaGroups(quota.groups).map(group => [
    group.name,
    ...orderedBuckets(group.buckets).map(bucket => {
      const reset = exactReset(bucket.resetTime, locale);
      return `${quotaWindow(bucket, locale)} ${quotaValue(bucket, locale)}${reset ? ` · ${L('重置', 'Resets')} ${reset}` : ''}`;
    })
  ].join('\n')).join('\n\n');
  const lowest = fractional.length ? Math.min(...fractional.map(bucket => bucket.remainingFraction!)) : null;
  return (
    <button
      type="button" className="composer-quota" data-testid="composer-quota" data-tone={quotaTone(lowest)}
      title={title} aria-label={L(`刷新额度 · ${label}`, `Refresh quota · ${label}`)} aria-busy={refreshing}
      onClick={async () => {
        if (refreshing) return;
        setRefreshing(true);
        try { await refresh(); } catch { /* Keep the last reading. */ }
        finally { setRefreshing(false); }
      }}
    >
      {label}
    </button>
  );
}
