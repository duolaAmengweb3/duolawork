import { useEffect, useState } from 'react';
import { noticeKinds, type NotificationSettings } from '../shared/notification-types.js';
import { useI18n } from './lib/i18n.js';
import { workMateRequest } from './WorkMatePanel.js';

const endpoint = '/api/v2/settings/notifications';
const labels = [['权限与私密输入', 'Approvals and private input'], ['定时任务和长对话完成', 'Scheduled and long runs completed'],
  ['运行失败和节点离线', 'Failures and offline nodes'], ['额度降至 20%', 'Quota at 20%']];

export default function SettingsNotifications() {
  const { L } = useI18n();
  const [settings, setSettings] = useState<NotificationSettings>();
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void workMateRequest<NotificationSettings>(endpoint, 'GET').then(value => {
      if (!value.dndStart && !value.dndEnd) value.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      setSettings(value);
    }).catch(() => setMessage(L('通知设置读取失败', 'Unable to load notification settings')));
  }, [L]);
  if (!settings) return <p role="status">{message}</p>;
  const update = (patch: Partial<NotificationSettings>) => setSettings({ ...settings, ...patch });
  return <form className="notification-settings grid gap-2 text-sm" onSubmit={async e => {
    e.preventDefault();
    setSaving(true);
    try {
      setSettings(await workMateRequest<NotificationSettings>(endpoint, 'PUT', settings));
      setMessage(L('已保存', 'Saved'));
    } catch { setMessage(L('保存失败', 'Unable to save')); }
    finally { setSaving(false); }
  }}>
    <div className="flex flex-wrap gap-x-4">
      <label><input type="checkbox" checked={settings.enabled} onChange={e => update({ enabled: e.target.checked })} /> {L('启用通知', 'Enable notifications')}</label>
      <label><input type="checkbox" checked={settings.browser} onChange={async e => {
        const enable = e.target.checked;
        const permission = enable && 'Notification' in window ? await Notification.requestPermission().catch(() => 'denied') : 'denied';
        update({ browser: enable && permission === 'granted' });
        if (enable && permission !== 'granted') setMessage(L('请在浏览器中允许系统通知', 'Allow system notifications in your browser'));
      }} /> {L('浏览器系统通知', 'Browser notifications')}</label>
    </div>
    <div className="flex flex-wrap gap-x-4">
      {noticeKinds.map((kind, i) => <label key={kind}><input type="checkbox" checked={settings.events[kind]}
        onChange={e => update({ events: { ...settings.events, [kind]: e.target.checked } })} /> {L(labels[i][0], labels[i][1])}</label>)}
    </div>
    <div className="notification-fields">
      <label>{L('免打扰开始', 'Quiet hours start')}<input className="dw-input" type="time" value={settings.dndStart} onChange={e => update({ dndStart: e.target.value })} /></label>
      <label>{L('免打扰结束', 'Quiet hours end')}<input className="dw-input" type="time" value={settings.dndEnd} onChange={e => update({ dndEnd: e.target.value })} /></label>
      <label>{L('时区', 'Time zone')}<input className="dw-input" value={settings.timezone} onChange={e => update({ timezone: e.target.value })} /></label>
      <label>{L('冷却（分钟）', 'Cooldown (minutes)')}<input className="dw-input" type="number" min="15" max="1440"
        value={settings.cooldownMinutes || ''} onChange={e => update({ cooldownMinutes: Number(e.target.value) })} /></label>
    </div>
    <div className="notification-fields">
      <label>{L('DuolaBase 连接器 ID', 'DuolaBase connector ID')}<input className="dw-input"
        value={settings.connectorId} onChange={e => update({ connectorId: e.target.value })} /></label>
      <label>{L('发送工具名', 'Send tool name')}<input className="dw-input"
        value={settings.connectorTool} onChange={e => update({ connectorTool: e.target.value })} /></label>
    </div>
    <div className="flex flex-wrap gap-x-3">
      {(['text', 'feishu', 'wecom', 'webhook'] as const).map((format, i) => <label key={format}><input type="radio" name="notification-format"
        checked={settings.connectorFormat === format} onChange={() => update({ connectorFormat: format })} /> {[
          L('文本', 'Text'), L('飞书', 'Feishu'), L('企业微信', 'WeCom'), 'Webhook'
        ][i]}</label>)}
    </div>
    <div className="flex items-center gap-2"><button className="dw-btn dw-btn-primary" disabled={saving}>{L('保存通知设置', 'Save notifications')}</button>
      <span role="status">{message}</span></div>
  </form>;
}
