import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell,
  Check,
  Droplets,
  Laptop,
  MoonStar,
  Play,
  RotateCcw,
  Send,
  Sparkles,
  Volume2,
  VolumeX,
  Webhook,
  Wind
} from 'lucide-react';
import {
  noticeKinds,
  notificationSoundFile,
  type NoticeSound,
  type NotificationSettings
} from '../shared/notification-types.js';
import { useI18n } from './lib/i18n.js';
import { workMateRequest } from './WorkMatePanel.js';

const endpoint = '/api/v2/settings/notifications';

const soundPresets: Array<{
  id: NoticeSound;
  zh: string;
  en: string;
  descZh: string;
  descEn: string;
  icon: typeof Sparkles;
}> = [
  { id: 'soft', zh: '轻柔木琴', en: 'Soft marimba', descZh: '轻打扰默认', descEn: 'Gentle default', icon: Sparkles },
  { id: 'drop', zh: '静谧水滴', en: 'Quiet waterdrop', descZh: '极轻单音', descEn: 'Minimal drop', icon: Droplets },
  { id: 'breeze', zh: '微风轻铃', en: 'Gentle breeze', descZh: '清透长尾', descEn: 'Airy chime', icon: Wind },
  { id: 'system', zh: '跟随系统', en: 'System default', descZh: 'OS 原生音', descEn: 'OS sound', icon: Laptop },
  { id: 'silent', zh: '仅弹窗静音', en: 'Silent', descZh: '零声音打扰', descEn: 'Banner only', icon: VolumeX }
];

const eventLabels: Array<[string, string]> = [
  ['权限与私密输入', 'Approvals and private input'],
  ['定时任务和长对话完成', 'Scheduled and long runs completed'],
  ['运行失败和节点离线', 'Failures and offline nodes'],
  ['额度降至 20%', 'Quota at 20%']
];

type NativeNotifierBridge = {
  getPermissionStatus: () => Promise<boolean>;
  requestPermission: () => Promise<boolean>;
};

export default function SettingsNotifications() {
  const { L } = useI18n();
  const [settings, setSettings] = useState<NotificationSettings>();
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [nativeGranted, setNativeGranted] = useState<boolean | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const nativeNotifier = (typeof window !== 'undefined'
    ? (window as unknown as { duolaworkMobileNotifier?: NativeNotifierBridge }).duolaworkMobileNotifier
    : undefined);

  useEffect(() => () => {
    previewAudioRef.current?.pause();
    previewAudioRef.current = null;
  }, []);

  const loadSettings = useCallback(() => {
    setLoadError('');
    void workMateRequest<NotificationSettings>(endpoint, 'GET')
      .then(value => {
        if (!value.dndStart && !value.dndEnd) value.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        setSettings(value);
      })
      .catch(() => setLoadError(L('通知设置读取失败', 'Unable to load notification settings')));
    if (nativeNotifier) {
      void nativeNotifier.getPermissionStatus().then(setNativeGranted).catch(() => {});
    }
  }, [L, nativeNotifier]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  if (!settings) {
    if (loadError) {
      return (
        <section className="dw-scard">
          <div className="dw-sempty justify-between flex-wrap">
            <span role="status" className="text-destructive-foreground">{loadError}</span>
            <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" onClick={loadSettings}>
              <RotateCcw size={13} />
              <span>{L('重试', 'Retry')}</span>
            </button>
          </div>
        </section>
      );
    }
    return (
      <div className="flex flex-col gap-4" aria-busy="true" role="status" aria-label={L('加载中', 'Loading')}>
        <div className="dw-skel h-40" />
        <div className="dw-skel h-32" />
      </div>
    );
  }

  const update = (patch: Partial<NotificationSettings>) => setSettings({ ...settings, ...patch });
  const activeSound: NoticeSound = settings.sound ?? 'soft';
  const activeVol = Number.isFinite(Number(settings.soundVolume)) ? Math.min(1, Math.max(0.1, Number(settings.soundVolume))) : 0.4;
  const volFillPct = `${Math.round(((activeVol - 0.1) / 0.9) * 100)}%`;

  const playPreview = (sound?: NoticeSound, volume?: number) => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    const file = notificationSoundFile(sound, 'completion');
    if (!file || typeof Audio === 'undefined') return;
    const audio = new Audio('/sounds/' + file);
    const rawVol = Number(volume);
    audio.volume = Number.isFinite(rawVol) ? Math.min(1, Math.max(0.1, rawVol)) : 0.4;
    previewAudioRef.current = audio;
    void audio.play().catch(() => {});
  };

  const handleSendTest = async () => {
    setTesting(true);
    setMessage('');
    try {
      await workMateRequest(endpoint + '/test', 'POST', {
        sound: activeSound,
        soundVolume: activeVol
      });
      setMessage(L('测试通知已发送', 'Test alert sent'));
    } catch {
      setMessage(L('测试通知发送失败', 'Failed to send test alert'));
    } finally {
      setTesting(false);
    }
  };

  return (
    <form
      className="notification-settings flex flex-col gap-4 text-sm"
      onSubmit={async e => {
        e.preventDefault();
        setSaving(true);
        try {
          setSettings(await workMateRequest<NotificationSettings>(endpoint, 'PUT', settings));
          setMessage(L('已保存', 'Saved'));
        } catch {
          setMessage(L('保存失败', 'Unable to save'));
        } finally {
          setSaving(false);
        }
      }}
    >
      {/* 1. 提示音与音量 */}
      <section className="dw-scard">
        <header className="dw-scard-hd">
          <div className="dw-scard-hd-main">
            <span className="dw-scard-icon"><Volume2 size={16} /></span>
            <div>
              <h2 className="dw-scard-title">{L('提示音与音量', 'Alert sound & volume')}</h2>
              <p className="dw-scard-desc">
                {L('默认使用低打扰轻柔提示音，待审批事件会自动使用更清晰的提示音色', 'Gentle chimes by default with a clearer two-note cue for approvals')}
              </p>
            </div>
          </div>
        </header>

        <div className="dw-scard-body">
          <div
            className="dw-sound-grid"
            role="radiogroup"
            aria-label={L('提示音', 'Alert sound')}
            data-testid="notification-sound-picker"
          >
            {soundPresets.map(item => {
              const Icon = item.icon;
              const selected = activeSound === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-testid={`sound-tile-${item.id}`}
                  className="dw-sound-tile"
                  onClick={() => {
                    update({ sound: item.id });
                    playPreview(item.id, activeVol);
                  }}
                >
                  <span className="dw-sound-tile-top">
                    <Icon size={15} />
                    {selected && <span className="dw-sound-tile-dot" />}
                  </span>
                  <span className="dw-sound-tile-name">{L(item.zh, item.en)}</span>
                  <span className="dw-sound-tile-desc">{L(item.descZh, item.descEn)}</span>
                </button>
              );
            })}
          </div>

          {['soft', 'drop', 'breeze'].includes(activeSound) && (
            <div className="dw-vol-bar">
              <label htmlFor="dw-sound-volume" className="dw-vol-label">
                <Volume2 size={14} className="text-muted-foreground" />
                <span>{L('提示音量', 'Volume')}</span>
              </label>
              <input
                id="dw-sound-volume"
                aria-label={L('提示音量', 'Volume')}
                type="range"
                min={0.1}
                max={1}
                step={0.05}
                value={activeVol}
                onChange={e => update({ soundVolume: Number(e.target.value) })}
                className="dw-range"
                style={{ '--vol-pct': volFillPct } as React.CSSProperties}
              />
              <div className="dw-vol-actions">
                <span className="dw-vol-pct">{Math.round(activeVol * 100)}%</span>
                <button
                  type="button"
                  className="dw-btn dw-btn-outline dw-btn-sm shrink-0"
                  onClick={() => playPreview(activeSound, activeVol)}
                >
                  <Play size={12} />
                  <span>{L('试听', 'Preview')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 2. 设备即时提醒 */}
      <section className="dw-scard">
        <header className="dw-scard-hd">
          <div className="dw-scard-hd-main">
            <span className="dw-scard-icon"><Bell size={16} /></span>
            <div>
              <h2 className="dw-scard-title">{L('设备即时提醒', 'Device alerts')}</h2>
              <p className="dw-scard-desc">
                {L('控制电脑桌面与手机端弹窗渠道以及触发提醒的事件类型', 'Control desktop & mobile banners and which events notify you')}
              </p>
            </div>
          </div>
          {nativeNotifier && nativeGranted === false && (
            <button
              type="button"
              className="dw-btn dw-btn-outline dw-btn-sm"
              onClick={() =>
                void nativeNotifier.requestPermission().then(ok => {
                  setNativeGranted(ok);
                  setMessage(ok ? L('手机系统通知权限已开启', 'Mobile notifications enabled') : L('请在手机系统设置中允许通知', 'Enable notifications in Android Settings'));
                })
              }
            >
              {L('开启手机系统通知权限', 'Enable mobile notification permission')}
            </button>
          )}
        </header>

        <div className="dw-srow">
          <div className="dw-srow-meta">
            <label htmlFor="dw-alert-desktop" className="dw-srow-label">{L('电脑端系统通知', 'Desktop system alerts')}</label>
            <p className="dw-srow-hint">{L('工作台窗口在后台或聚焦其他会话时弹出桌面提醒', 'Show desktop banner when DuolaWork is in background or focused elsewhere')}</p>
          </div>
          <input
            id="dw-alert-desktop"
            type="checkbox"
            className="dw-switch"
            checked={settings.desktopAlerts !== false}
            onChange={e => update({ desktopAlerts: e.target.checked })}
          />
        </div>

        <div className="dw-srow">
          <div className="dw-srow-meta">
            <label htmlFor="dw-alert-mobile" className="dw-srow-label">{L('手机端系统通知', 'Mobile system alerts')}</label>
            <p className="dw-srow-hint">{L('同步向已登录的手机 App 或移动端浏览器推送实时通知', 'Push live alerts to signed-in mobile devices')}</p>
          </div>
          <input
            id="dw-alert-mobile"
            type="checkbox"
            className="dw-switch"
            checked={settings.mobileAlerts !== false}
            onChange={e => update({ mobileAlerts: e.target.checked })}
          />
        </div>

        <div className="dw-srow">
          <div className="dw-srow-meta">
            <label htmlFor="dw-alert-approval" className="dw-srow-label">{L('待审批 / 待确认提醒', 'Alert on approvals')}</label>
            <p className="dw-srow-hint">{L('智能体请求执行敏感操作或等待私密输入时即时提醒', 'Notify immediately when an agent needs approval or secret input')}</p>
          </div>
          <input
            id="dw-alert-approval"
            type="checkbox"
            className="dw-switch"
            checked={settings.alertOnApproval !== false}
            onChange={e => update({ alertOnApproval: e.target.checked })}
          />
        </div>

        <div className="dw-srow">
          <div className="dw-srow-meta">
            <label htmlFor="dw-alert-completion" className="dw-srow-label">{L('对话 / 任务完成提醒', 'Alert on completions')}</label>
            <p className="dw-srow-hint">{L('长对话回合、后台定时任务或异常结束时提醒你回来查看', 'Notify when a turn, scheduled task or background run finishes')}</p>
          </div>
          <input
            id="dw-alert-completion"
            type="checkbox"
            className="dw-switch"
            checked={settings.alertOnCompletion !== false}
            onChange={e => update({ alertOnCompletion: e.target.checked })}
          />
        </div>
      </section>

      {/* 3. 免打扰与事件规则 */}
      <section className="dw-scard">
        <header className="dw-scard-hd">
          <div className="dw-scard-hd-main">
            <span className="dw-scard-icon"><MoonStar size={16} /></span>
            <div>
              <h2 className="dw-scard-title">{L('免打扰与通知规则', 'Quiet hours & event rules')}</h2>
              <p className="dw-scard-desc">
                {L('设定休息时段免打扰、相同事件防抖冷却与浏览器订阅事件', 'Configure quiet schedule, deduplication cooldown & subscribed events')}
              </p>
            </div>
          </div>
        </header>

        <div className="dw-srow">
          <div className="dw-srow-meta">
            <label htmlFor="dw-notify-enabled" className="dw-srow-label">{L('启用通知', 'Enable notifications')}</label>
            <p className="dw-srow-hint">{L('开启后按下方订阅事件触发浏览器与外部推送', 'Enable event-driven browser and connector delivery below')}</p>
          </div>
          <input
            id="dw-notify-enabled"
            type="checkbox"
            className="dw-switch"
            checked={settings.enabled}
            onChange={e => update({ enabled: e.target.checked })}
          />
        </div>

        <div className="dw-srow">
          <div className="dw-srow-meta">
            <label htmlFor="dw-notify-browser" className="dw-srow-label">{L('浏览器系统通知', 'Browser notifications')}</label>
            <p className="dw-srow-hint">{L('在标准网页标签页切到后台时使用浏览器系统通知', 'Show browser notification when workbench web tab is backgrounded')}</p>
          </div>
          <input
            id="dw-notify-browser"
            type="checkbox"
            className="dw-switch"
            checked={settings.browser}
            onChange={async e => {
              const enable = e.target.checked;
              const permission = enable && 'Notification' in window ? await Notification.requestPermission().catch(() => 'denied') : 'denied';
              update({ browser: enable && permission === 'granted' });
              if (enable && permission !== 'granted') setMessage(L('请在浏览器中允许系统通知', 'Allow system notifications in your browser'));
            }}
          />
        </div>

        <div className="dw-srow-grid">
          {noticeKinds.map((kind, i) => (
            <div key={kind} className="dw-srow-cell">
              <label htmlFor={`dw-event-${kind}`}>{L(eventLabels[i][0], eventLabels[i][1])}</label>
              <input
                id={`dw-event-${kind}`}
                type="checkbox"
                className="dw-switch"
                checked={settings.events[kind]}
                onChange={e => update({ events: { ...settings.events, [kind]: e.target.checked } })}
              />
            </div>
          ))}
        </div>

        <div className="dw-scard-body">
          <div className="dw-sgrid">
            <label className="dw-sfield">
              <span>{L('免打扰开始', 'Quiet hours start')}</span>
              <input
                className="dw-input"
                type="time"
                value={settings.dndStart}
                onChange={e => update({ dndStart: e.target.value })}
              />
            </label>
            <label className="dw-sfield">
              <span>{L('免打扰结束', 'Quiet hours end')}</span>
              <input
                className="dw-input"
                type="time"
                value={settings.dndEnd}
                onChange={e => update({ dndEnd: e.target.value })}
              />
            </label>
            <label className="dw-sfield">
              <span>{L('时区', 'Time zone')}</span>
              <input
                className="dw-input"
                value={settings.timezone}
                onChange={e => update({ timezone: e.target.value })}
              />
            </label>
            <label className="dw-sfield">
              <span>{L('冷却（分钟）', 'Cooldown (minutes)')}</span>
              <input
                className="dw-input"
                type="number"
                min="15"
                max="1440"
                value={settings.cooldownMinutes || ''}
                onChange={e => update({ cooldownMinutes: Number(e.target.value) })}
              />
            </label>
          </div>
        </div>
      </section>

      {/* 4. 外部推送连接器 */}
      <section className="dw-scard">
        <header className="dw-scard-hd">
          <div className="dw-scard-hd-main">
            <span className="dw-scard-icon"><Webhook size={16} /></span>
            <div>
              <h2 className="dw-scard-title">{L('外部推送连接器（可选）', 'External push connector')}</h2>
              <p className="dw-scard-desc">
                {L('绑定 DuolaBase 连接器后可同步发送消息到飞书、企业微信或 Webhook', 'Forward alerts to Feishu, WeCom or custom webhook via DuolaBase')}
              </p>
            </div>
          </div>
        </header>

        <div className="dw-scard-body">
          <div className="dw-sgrid">
            <label className="dw-sfield">
              <span>{L('DuolaBase 连接器 ID', 'DuolaBase connector ID')}</span>
              <input
                className="dw-input"
                placeholder="conn_..."
                value={settings.connectorId}
                onChange={e => update({ connectorId: e.target.value })}
              />
            </label>
            <label className="dw-sfield">
              <span>{L('发送工具名', 'Send tool name')}</span>
              <input
                className="dw-input"
                placeholder="send_text"
                value={settings.connectorTool}
                onChange={e => update({ connectorTool: e.target.value })}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-xs font-medium text-muted-foreground">{L('推送载荷格式', 'Payload format')}</span>
            <div className="dw-seg" role="radiogroup" aria-label={L('推送载荷格式', 'Payload format')}>
              {(['text', 'feishu', 'wecom', 'webhook'] as const).map((format, i) => {
                const active = settings.connectorFormat === format;
                return (
                  <label key={format} className="dw-seg-btn" data-active={active}>
                    <input
                      type="radio"
                      name="notification-format"
                      className="sr-only"
                      checked={active}
                      onChange={() => update({ connectorFormat: format })}
                    />
                    <span>{[L('文本', 'Text'), L('飞书', 'Feishu'), L('企业微信', 'WeCom'), 'Webhook'][i]}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      <div className="dw-sbar">
        <span role="status" className="text-xs text-muted-foreground">{message}</span>
        <div className="dw-sbar-actions">
          <button
            type="button"
            className="dw-btn dw-btn-outline"
            disabled={testing}
            onClick={() => void handleSendTest()}
          >
            <Send size={13} />
            <span>{testing ? L('发送中…', 'Sending…') : L('发送测试通知', 'Send test alert')}</span>
          </button>
          <button className="dw-btn dw-btn-primary" disabled={saving}>
            <Check size={14} />
            <span>{L('保存通知设置', 'Save notifications')}</span>
          </button>
        </div>
      </div>
    </form>
  );
}
