import { useEffect, useState } from 'react';
import { noticeKinds, type NotificationSettings } from '../shared/notification-types.js';
import { useI18n } from './lib/i18n.js';
import { workMateRequest } from './WorkMatePanel.js';

const endpoint = '/api/v2/settings/notifications';
const labels = [['权限与私密输入', 'Approvals and private input'], ['定时任务和长对话完成', 'Scheduled and long runs completed'],
  ['运行失败和节点离线', 'Failures and offline nodes'], ['额度降至 20%', 'Quota at 20%']];

type NativeNotifierBridge = {
  getPermissionStatus: () => Promise<boolean>;
  requestPermission: () => Promise<boolean>;
};

export default function SettingsNotifications() {
  const { L } = useI18n();
  const [settings, setSettings] = useState<NotificationSettings>();
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [nativeGranted, setNativeGranted] = useState<boolean | null>(null);
  const nativeNotifier = (typeof window !== 'undefined'
    ? (window as unknown as { duolaworkMobileNotifier?: NativeNotifierBridge }).duolaworkMobileNotifier
    : undefined);

  useEffect(() => {
    void workMateRequest<NotificationSettings>(endpoint, 'GET').then(value => {
      if (!value.dndStart && !value.dndEnd) value.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      setSettings(value);
    }).catch(() => setMessage(L('通知设置读取失败', 'Unable to load notification settings')));
    if (nativeNotifier) {
      void nativeNotifier.getPermissionStatus().then(setNativeGranted).catch(() => {});
    }
  }, [L, nativeNotifier]);

  if (!settings) return <p role="status">{message}</p>;
  const update = (patch: Partial<NotificationSettings>) => setSettings({ ...settings, ...patch });

  const handleSendTest = async () => {
    setTesting(true);
    setMessage('');
    try {
      await workMateRequest(endpoint + '/test', 'POST', {});
      setMessage(L('测试通知已发送', 'Test alert sent'));
    } catch {
      setMessage(L('测试通知发送失败', 'Failed to send test alert'));
    } finally {
      setTesting(false);
    }
  };

  return <form className="notification-settings grid gap-3 text-sm" onSubmit={async e => {
    e.preventDefault();
    setSaving(true);
    try {
      setSettings(await workMateRequest<NotificationSettings>(endpoint, 'PUT', settings));
      setMessage(L('已保存', 'Saved'));
    } catch { setMessage(L('保存失败', 'Unable to save')); }
    finally { setSaving(false); }
  }}>
    <div className="flex flex-wrap gap-x-4 gap-y-1">
      <label><input type="checkbox" checked={settings.desktopAlerts !== false} onChange={e => update({ desktopAlerts: e.target.checked })} /> {L('电脑端系统通知', 'Desktop system alerts')}</label>
      <label><input type="checkbox" checked={settings.mobileAlerts !== false} onChange={e => update({ mobileAlerts: e.target.checked })} /> {L('手机端系统通知', 'Mobile system alerts')}</label>
      <label><input type="checkbox" checked={settings.alertOnApproval !== false} onChange={e => update({ alertOnApproval: e.target.checked })} /> {L('待审批 / 待确认提醒', 'Alert on approvals')}</label>
      <label><input type="checkbox" checked={settings.alertOnCompletion !== false} onChange={e => update({ alertOnCompletion: e.target.checked })} /> {L('对话 / 任务完成提醒', 'Alert on completions')}</label>
    </div>

    {nativeNotifier && nativeGranted === false && (
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="dw-btn dw-btn-outline dw-btn-sm"
          onClick={() => void nativeNotifier.requestPermission().then(ok => {
            setNativeGranted(ok);
            setMessage(ok ? L('手机系统通知权限已开启', 'Mobile notifications enabled') : L('请在手机系统设置中允许通知', 'Enable notifications in Android Settings'));
          })}
        >
          {L('开启手机系统通知权限', 'Enable mobile notification permission')}
        </button>
      </div>
    )}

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
    <div className="flex flex-wrap items-center gap-2">
      <button className="dw-btn dw-btn-primary" disabled={saving}>{L('保存通知设置', 'Save notifications')}</button>
      <button type="button" className="dw-btn dw-btn-outline" disabled={testing} onClick={() => void handleSendTest()}>
        {testing ? L('发送中…', 'Sending…') : L('发送测试通知', 'Send test alert')}
      </button>
      <span role="status">{message}</span>
    </div>
  </form>;
}
