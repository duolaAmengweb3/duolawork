import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Gauge, RefreshCw } from 'lucide-react';
import { isMemberQuotaSupported, type MemberQuotaBucket, type MemberQuotaGroup, type MemberQuotaSnapshot, type MemberRecord } from '../shared/types.js';
import { useI18n, type Locale } from './lib/i18n.js';
import { useViewCache, useViewData } from './view-cache.js';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './components/ui/menu.js';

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
  const fiveHours = bucket.window === '5h' || (!bucket.window && /(?:^|-)5h$|five.hour/i.test(bucket.id));
  if (fiveHours) return compact ? '5h' : locale === 'en' ? '5 hours' : '5 小时';
  if (bucket.window === 'weekly' || (!bucket.window && bucket.id.includes('weekly'))) {
    return locale === 'en' ? 'Week' : compact ? '周' : '本周';
  }
  const duration = bucket.window?.match(/^(\d+)([dhm])$/);
  if (duration) {
    if (compact || locale === 'en') return bucket.window!;
    const units = { d: '天', h: '小时', m: '分钟' };
    return `${duration[1]} ${units[duration[2] as keyof typeof units]}`;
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

function quotaGroups(quota: MemberQuotaSnapshot) {
  if (quota.provider === 'codex') return quota.groups;
  return [...quota.groups].sort((a, b) => Number(/^Gemini/i.test(b.name)) - Number(/^Gemini/i.test(a.name)));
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
  const { L, locale } = useI18n();
  const [otherOpen, setOtherOpen] = useState(false);
  if (!quota || quota.status === 'unsupported') return null;
  if (quota.status !== 'ok') {
    const message = quota.status === 'auth_required' ? L('账号未登录', 'Account not signed in')
      : quota.message === 'node_update_required' ? L('更新节点后可查看额度', 'Update node to view quota')
      : quota.message === 'node_offline' ? L('节点离线，额度暂不可用', 'Node offline; quota unavailable')
      : L('额度暂不可用', 'Quota unavailable');
    return <p className="quota-message" data-testid="member-quota">{message}</p>;
  }
  const [primary, ...other] = quotaGroups(quota);
  if (!primary) return null;
  const credits = quota.remainingCredits != null && (quota.provider === 'codex' || quota.remainingCredits > 0)
    ? new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'zh-CN', { maximumFractionDigits: 1 }).format(quota.remainingCredits)
    : null;
  return (
    <section className="member-quota" data-testid="member-quota" data-member-id={quota.memberId}
      aria-label={L('账号剩余额度', 'Account quota')}>
      <div className="quota-bucket-line">
        <span className="quota-heading">{L('账号剩余额度', 'Account quota')}</span>
        {credits && (
          <span className="quota-reset">{L(`${credits} 点数`, `${credits} credits`)}</span>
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
          {otherOpen && other.map((group, index) => <QuotaGroup key={`${group.name}:${index}`} group={group} showName />)}
        </div>
      )}
    </section>
  );
}

function compactQuota(quota: MemberQuotaSnapshot | null | undefined, locale: Locale, now = Date.now()) {
  if (quota?.status !== 'ok') return;
  const groups = quotaGroups(quota);
  const [primary] = groups;
  if (!primary) return;
  const buckets = orderedBuckets(primary.buckets);
  const fractional = buckets.filter(bucket => bucket.remainingFraction !== null);
  const highlighted = fractional.filter(bucket => ['weekly', '5h'].includes(bucket.window ?? ''));
  const compact = highlighted.length ? highlighted.slice(0, 2) : buckets.slice(0, 2);
  const label = compact.map(bucket => `${quotaWindow(bucket, locale, true)} ${quotaValue(bucket, locale)}`).join(' · ');
  const title = groups.map(group => [
    group.name,
    ...orderedBuckets(group.buckets).map(bucket => {
      const reset = exactReset(bucket.resetTime, locale);
      const countdown = quotaResetCountdown(bucket.resetTime, locale, now);
      return `${quotaWindow(bucket, locale)} ${quotaValue(bucket, locale)}${reset ? ` · ${countdown} (${reset})` : ''}`;
    })
  ].join('\n')).join('\n\n');
  const lowest = fractional.length ? Math.min(...fractional.map(bucket => bucket.remainingFraction!)) : null;
  const nextReset = compact.map(bucket => bucket.resetTime).filter((time): time is string => Boolean(time)).sort()[0];
  return { label, title, nextReset, tone: quotaTone(lowest) };
}

export function NodeQuota({ quota }: { quota?: MemberQuotaSnapshot }) {
  const { locale } = useI18n();
  const compact = compactQuota(quota, locale);
  return compact && <span className="composer-quota node-quota" data-tone={compact.tone} title={compact.title}>{compact.label}</span>;
}

export function ComposerQuota({ member, revision }: { member?: MemberRecord | null; revision?: string }) {
  const { L, locale } = useI18n();
  const supported = isMemberQuotaSupported(member);
  const { data, read, refresh } = useQuotaData<{ quota: MemberQuotaSnapshot | null }>(
    `/api/v2/members/${encodeURIComponent(member?.id ?? '')}/quota`, supported
  );
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => { void read().catch(() => {}); }, [read, revision]);
  const quota = data?.quota;
  const compact = compactQuota(quota, locale, now);
  const nextReset = compact?.nextReset;
  useEffect(() => {
    if (!nextReset) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [nextReset]);
  if (!compact) return null;
  const { label, title, tone } = compact;
  const countdown = nextReset ? quotaResetCountdown(nextReset, locale, now) : '';
  const summary = countdown ? `${label} · ${countdown}` : label;
  async function refreshQuota() {
    if (refreshing) return;
    setRefreshing(true);
    try { await refresh(); } catch { /* Keep the last reading. */ }
    finally { setRefreshing(false); }
  }
  return (
    <>
      <button
        type="button" className="composer-quota" data-testid="composer-quota" data-tone={tone}
        title={title} aria-label={L(`刷新额度 · ${summary}`, `Refresh quota · ${summary}`)}
        aria-busy={refreshing} onClick={refreshQuota}
      >
        {summary}
      </button>
      <div className="composer-quota-menu composer-quota" data-tone={tone}>
        <Menu>
          <MenuTrigger>
            <Gauge size={15} aria-hidden="true" />
            <span className="sr-only">{L('查看额度', 'View quota')}</span>
          </MenuTrigger>
          <MenuPopup align="start" className="bottom-full top-auto mb-2 mt-0 w-52">
            <div className="max-h-44 overflow-y-auto whitespace-pre-line px-2 py-1.5 text-xs text-foreground">
              {title}
            </div>
            <MenuItem disabled={refreshing} onClick={refreshQuota}>
              <RefreshCw />{L('刷新额度', 'Refresh quota')}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </>
  );
}
