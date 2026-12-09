import { createHash } from 'node:crypto';
import { noticeKinds, noticeSounds, type NoticeKind, type NoticeSound, type NotificationSettings, type WorkbenchNotice } from '../shared/notification-types.js';
import type { ExecutionNodeRecord, MemberQuotaSnapshot, ThreadMessageRecord, TurnApproval } from '../shared/types.js';
import type { DuolaWorkDatabase } from './db.js';
import { redactSecrets } from './drivers/types.js';
import type { ServerEventListener } from './threads.js';

const key = 'notifications';
const longTurnMs = 5 * 60_000;
const titles = {
  approval: 'DuolaWork 有一项操作待确认',
  secret: 'DuolaWork 有一项私密输入待处理',
  scheduled: 'DuolaWork 定时任务已完成',
  completed: 'DuolaWork 长时间对话已完成',
  failed: 'DuolaWork 有一次运行失败或超时',
  offline: 'DuolaWork 有一台执行节点离线超过两分钟',
  quota: 'DuolaWork 有一个账号剩余额度不超过 20%'
};

const textValue = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 100) : '';
const timeValue = (value: unknown) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(textValue(value)) ? textValue(value) : '';

export function normalizeNotifications(input: Partial<NotificationSettings> | null = {}): NotificationSettings {
  const value = input ?? {};
  let timezone = textValue(value.timezone) || 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { timezone = 'UTC'; }
  const rawVol = Number(value.soundVolume);
  return {
    enabled: value.enabled === true, browser: value.browser === true,
    events: Object.fromEntries(noticeKinds.map(kind => [kind, value.events?.[kind] !== false])) as NotificationSettings['events'],
    cooldownMinutes: Math.min(1440, Math.max(15, Math.floor(Number(value.cooldownMinutes) || 15))),
    dndStart: timeValue(value.dndStart), dndEnd: timeValue(value.dndEnd), timezone,
    connectorId: textValue(value.connectorId), connectorTool: textValue(value.connectorTool),
    connectorFormat: ['feishu', 'wecom', 'webhook'].includes(value.connectorFormat ?? '') ? value.connectorFormat! : 'text',
    desktopAlerts: value.desktopAlerts !== false,
    mobileAlerts: value.mobileAlerts !== false,
    alertOnApproval: value.alertOnApproval !== false,
    alertOnCompletion: value.alertOnCompletion !== false,
    sound: (noticeSounds as readonly string[]).includes(value.sound ?? '') ? (value.sound as NoticeSound) : 'soft',
    soundVolume: Number.isFinite(rawVol) ? Math.round(Math.min(1, Math.max(0.1, rawVol)) * 100) / 100 : 0.4
  };
}

function quiet(settings: NotificationSettings, now: number) {
  const { dndStart: start, dndEnd: end } = settings;
  if (!start || !end || start === end) return false;
  const local = new Intl.DateTimeFormat('en-GB', {
    timeZone: settings.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(now);
  return start < end ? local >= start && local < end : local >= start || local < end;
}

export function isQuietHours(settings: NotificationSettings, now = Date.now()) {
  return quiet(settings, now);
}

export class Notifications {
  constructor(
    private readonly db: DuolaWorkDatabase,
    private readonly browser: (message: WorkbenchNotice) => void,
    private readonly connector: (payload: Record<string, unknown>) => Promise<unknown>,
    private readonly cloudOrigin: string,
    private readonly clock = Date.now
  ) {}

  get settings() { return normalizeNotifications(this.db.getSetting(key, {})); }

  setSettings(input: Partial<NotificationSettings>) {
    const settings = normalizeNotifications(input);
    this.db.setSetting(key, settings);
    return settings;
  }

  get monitorsQuota() {
    const settings = this.settings;
    return settings.enabled && settings.events.quota && !!(settings.browser || (settings.connectorId && settings.connectorTool));
  }

  handleEvent(ev: Parameters<ServerEventListener>[0], isScheduled: (taskId: string) => boolean) {
    if (ev.type === 'approval.created') {
      const approval = ev.payload as TurnApproval;
      return this.send('confirmation', ev.threadId, approval.id, approval.kind === 'secret' ? 'secret' : 'approval', approval.id);
    }
    if (ev.type === 'task.run_failed' && ev.runId) return this.send('failure', ev.threadId, ev.runId, 'failed');
    if (ev.type === 'task.run_delivered' && ev.taskId && ev.runId && isScheduled(ev.taskId)) {
      return this.send('completion', ev.threadId, ev.runId, 'scheduled');
    }
    if (ev.type !== 'thread.message_updated') return;
    const message = ev.payload as ThreadMessageRecord | undefined;
    if (message?.authorKind !== 'agent' || !message.attemptId) return;
    if (message.turnStatus === 'failed') {
      return this.send('failure', ev.threadId, message.id, 'failed');
    }
    if (message.turnStatus === 'completed' && Date.parse(message.updatedAt) - Date.parse(message.createdAt) >= longTurnMs) {
      return this.send('completion', ev.threadId, message.id, 'completed', message.id);
    }
  }

  inspectNodes(nodes: ExecutionNodeRecord[], attached: ReadonlySet<string>) {
    for (const node of nodes) {
      if (!attached.has(node.id) || node.status !== 'offline' || !node.offlineSince) continue;
      if (this.clock() - Date.parse(node.offlineSince) < 120_000) continue;
      this.send('failure', undefined, node.offlineSince, 'offline', undefined, node.id);
    }
  }

  inspectQuota(quota: MemberQuotaSnapshot) {
    if (quota.status !== 'ok') return;
    const buckets = quota.groups.flatMap(group => group.buckets.map(bucket => ({ ...bucket, group: group.name })))
      .filter(bucket => bucket.remainingFraction !== null && bucket.remainingFraction <= 0.2);
    for (const bucket of buckets) {
      const duration = bucket.window === 'weekly' ? 7 * 86400_000 : 5 * 3600_000;
      const reset = Date.parse(bucket.resetTime ?? '');
      const cycle = Number.isFinite(reset) && reset > this.clock() ? bucket.resetTime : Math.floor(this.clock() / duration);
      const ttl = Number.isFinite(reset) && reset > this.clock() ? reset - this.clock() : duration;
      this.send('quota', undefined, JSON.stringify([bucket.group, bucket.id, cycle]), 'quota', undefined, quota.memberId, Math.max(ttl, 60_000));
    }
  }

  private send(kind: NoticeKind, threadId: string | undefined, event: string, label: keyof typeof titles, cardId?: string, subject?: string, ttl = 7 * 86400_000) {
    const settings = this.settings;
    const external = Boolean(settings.connectorId && settings.connectorTool);
    const now = this.clock();
    if (!settings.enabled || !settings.events[kind] || (!settings.browser && !external) || quiet(settings, now)) return;
    const scope = subject || threadId || '';
    const id = createHash('sha256').update(JSON.stringify([kind, scope, event])).digest('hex');
    const cooldownKey = JSON.stringify([kind, scope]);
    const sent = this.db.getSetting<Record<string, number>>('notifications.sent', {});
    const cooldowns = this.db.getSetting<Record<string, number>>('notifications.cooldowns', {});
    if ((sent[id] ?? 0) > now || (cooldowns[cooldownKey] ?? 0) > now) return;
    for (const [k, until] of Object.entries(sent)) if (until <= now) delete sent[k];
    for (const [k, until] of Object.entries(cooldowns)) if (until <= now) delete cooldowns[k];
    // Reserve delivery before invoking external I/O, so duplicate SSE/result events cannot send twice.
    this.db.inTransaction(() => {
      this.db.setSetting('notifications.sent', { ...sent, [id]: now + ttl });
      this.db.setSetting('notifications.cooldowns', { ...cooldowns, [cooldownKey]: now + settings.cooldownMinutes * 60_000 });
    });
    const target = new URLSearchParams(threadId ? { thread: threadId } : { view: 'members' });
    if (cardId) target.set('card', cardId);
    // Templates deliberately contain no excerpts, paths, connector credentials or names.
    const href = '/?' + target.toString();
    const title = redactSecrets(titles[label]);
    if (settings.browser) {
      this.browser({
        id, title, href, createdAt: now,
        kind: kind === 'confirmation' ? 'approval' : kind,
        sound: settings.sound,
        soundVolume: settings.soundVolume
      });
    }
    if (!external) return;
    const text = this.cloudOrigin ? title + '\n' + this.cloudOrigin + redactSecrets(href) : title;
    const args = settings.connectorFormat === 'feishu' ? { msg_type: 'text', content: { text } }
      : settings.connectorFormat === 'wecom' ? { msgtype: 'text', text: { content: text } }
        : { text };
    const body = settings.connectorFormat === 'webhook' ? { body: args } : args;
    void this.connector({ connectorId: settings.connectorId, toolName: settings.connectorTool, arguments: body }).catch(() => {});
  }
}
