import React, { useEffect, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Bell,
  Clock,
  KeyRound,
  LogOut,
  Moon,
  Plug,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Users
} from 'lucide-react';
import { PermissionPicker } from './PermissionPicker.js';
import { useI18n } from './lib/i18n.js';
import { workMateRequest } from './WorkMatePanel.js';
import type { AuthSessionRecord, PermissionMode, SettingsTab } from '../shared/types.js';

const ProjectSettings = React.lazy(() => import('./ProjectSettings.js'));
const Notifications = React.lazy(() => import('./SettingsNotifications.js'));
const Pairing = React.lazy(() => import('./ConnectPhoneModal.js'));
declare const __DW_NATIVE_SHELL__: boolean;

export default function SettingsPage({
  tab,
  onTab,
  close,
  dark,
  toggleTheme,
  buildId,
  archives,
  onArchive,
  children,
  mobileFooter,
  onLogout
}: {
  tab: SettingsTab;
  onTab: (tab: SettingsTab) => void;
  close: () => void;
  dark: boolean;
  toggleTheme: () => void;
  buildId: string;
  archives: { id: string; name: string }[];
  onArchive: (id: string) => void;
  children: React.ReactNode;
  mobileFooter?: React.ReactNode;
  onLogout?: () => Promise<void>;
}) {
  const { locale, toggleLocale, L } = useI18n();
  const [permission, setPermission] = useState<PermissionMode>('full_access');
  const [sessions, setSessions] = useState<AuthSessionRecord[]>([]);
  const [error, setError] = useState('');
  const [stopOnQuit, setStopOnQuit] = useState(false);
  const [maxChildren, setMaxChildren] = useState(3);

  const navItems: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
    { id: 'general', label: L('常规', 'General'), icon: <SlidersHorizontal size={15} /> },
    { id: 'members', label: L('成员与节点', 'Members & nodes'), icon: <Users size={15} /> },
    { id: 'connectors', label: L('连接器', 'Connectors'), icon: <Plug size={15} /> },
    { id: 'vault', label: L('凭证', 'Credentials'), icon: <KeyRound size={15} /> },
    { id: 'schedules', label: L('定时任务', 'Schedules'), icon: <Clock size={15} /> },
    { id: 'mobile', label: L('通知与手机', 'Notifications & mobile'), icon: <Bell size={15} /> }
  ];

  useEffect(() => {
    if (tab === 'general') {
      void workMateRequest<{ permissionMode: PermissionMode }>('/api/v2/settings/default-permission-mode')
        .then(value => setPermission(value.permissionMode))
        .catch(err => setError(err.message));
      void workMateRequest<{ maxConcurrent: number }>('/api/v2/settings/delegations')
        .then(value => setMaxChildren(value.maxConcurrent))
        .catch(err => setError(err.message));
      void workMateRequest<{ stopOnQuit: boolean }>('/api/v2/settings/desktop')
        .then(value => setStopOnQuit(value.stopOnQuit))
        .catch(err => setError(err.message));
    }
    if (tab === 'mobile') {
      void workMateRequest<{ sessions: AuthSessionRecord[] }>('/api/v2/auth/sessions')
        .then(value => setSessions(value.sessions))
        .catch(err => setError(err.message));
    }
  }, [tab]);

  return (
    <section className="settings-page" aria-label={L('设置', 'Settings')}>
      <header className="settings-heading">
        <button className="dw-btn dw-btn-ghost dw-btn-icon" onClick={close} aria-label={L('返回对话', 'Back to chat')}>
          <ArrowLeft size={17} />
        </button>
        <div className="settings-heading-title">
          <h1>{L('设置', 'Settings')}</h1>
          <span className="settings-heading-sub">
            {L('外观、协作偏好、提示音与多端设备管理', 'Appearance, collaboration defaults, alerts & connected devices')}
          </span>
        </div>
      </header>

      <div className="settings-layout">
        <nav className="settings-tabs" aria-label={L('设置分类', 'Settings categories')}>
          {navItems.map(item => (
            <button
              key={item.id}
              type="button"
              data-testid={'settings-tab-' + item.id}
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => {
                setError('');
                onTab(item.id);
              }}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="settings-content" key={tab}>
          {error && (
            <div className="px-6 pt-4">
              <p role="alert" className="text-xs text-destructive-foreground rounded-lg border border-border bg-card px-3 py-2">
                {error}
              </p>
            </div>
          )}

          {tab === 'general' ? (
            <div className="settings-stack">
              <section className="dw-scard">
                <header className="dw-scard-hd">
                  <div className="dw-scard-hd-main">
                    <span className="dw-scard-icon"><SlidersHorizontal size={16} /></span>
                    <div>
                      <h2 className="dw-scard-title">{L('外观与语言', 'Appearance & language')}</h2>
                      <p className="dw-scard-desc">{L('调整界面配色主题、显示语言与桌面退出行为', 'Customize theme polarity, language & desktop exit behavior')}</p>
                    </div>
                  </div>
                </header>

                <div className="dw-srow">
                  <div className="dw-srow-meta">
                    <span className="dw-srow-label">{L('外观主题', 'Appearance')}</span>
                    <p className="dw-srow-hint">{L('在浅色与深色工作台之间切换', 'Switch between light and dark workbench')}</p>
                  </div>
                  <div className="dw-seg" role="group" aria-label={L('外观', 'Appearance')}>
                    <button
                      type="button"
                      className="dw-seg-btn"
                      aria-pressed={!dark}
                      onClick={() => { if (dark) toggleTheme(); }}
                    >
                      <Sun size={13} />
                      <span>{L('浅色', 'Light')}</span>
                    </button>
                    <button
                      type="button"
                      className="dw-seg-btn"
                      aria-pressed={dark}
                      onClick={() => { if (!dark) toggleTheme(); }}
                    >
                      <Moon size={13} />
                      <span>{L('深色', 'Dark')}</span>
                    </button>
                  </div>
                </div>

                <div className="dw-srow">
                  <div className="dw-srow-meta">
                    <span className="dw-srow-label">{L('界面语言', 'Language')}</span>
                    <p className="dw-srow-hint">{L('点击即时切换工作台显示语言', 'Switch workbench display language')}</p>
                  </div>
                  <button
                    type="button"
                    data-testid="locale-toggle"
                    onClick={toggleLocale}
                    aria-label={locale === 'zh' ? '中文' : 'English'}
                    className="dw-seg"
                  >
                    <span className="dw-seg-btn" data-active={locale === 'zh'}>中文</span>
                    <span className="dw-seg-btn" data-active={locale === 'en'}>English</span>
                  </button>
                </div>

                {!__DW_NATIVE_SHELL__ && (
                  <div className="dw-srow">
                    <div className="dw-srow-meta">
                      <label htmlFor="stop-background" className="dw-srow-label">
                        {L('退出应用时同时停止空闲后台', 'Stop idle background service when quitting')}
                      </label>
                      <p className="dw-srow-hint">
                        {L('开启后退出桌面端且无活跃任务时自动停止本机服务', 'Automatically stop local server on quit when no tasks are active')}
                      </p>
                    </div>
                    <input
                      id="stop-background"
                      type="checkbox"
                      className="dw-switch"
                      checked={stopOnQuit}
                      onChange={async event => {
                        try {
                          const result = await workMateRequest<{ stopOnQuit: boolean }>('/api/v2/settings/desktop', 'PATCH', {
                            stopOnQuit: event.target.checked
                          });
                          setStopOnQuit(result.stopOnQuit);
                        } catch (err) {
                          setError((err as Error).message);
                        }
                      }}
                    />
                  </div>
                )}
              </section>

              <section className="dw-scard">
                <header className="dw-scard-hd">
                  <div className="dw-scard-hd-main">
                    <span className="dw-scard-icon"><Users size={16} /></span>
                    <div>
                      <h2 className="dw-scard-title">{L('默认协作偏好', 'Collaboration defaults')}</h2>
                      <p className="dw-scard-desc">{L('新建对话时的权限模式与并行子任务数量上限', 'Default permissions and concurrent delegation cap')}</p>
                    </div>
                  </div>
                </header>

                <div className="dw-srow">
                  <div className="dw-srow-meta">
                    <span className="dw-srow-label">{L('新对话默认权限', 'New conversation permissions')}</span>
                    <p className="dw-srow-hint">{L('控制新会话中的文件读写与命令执行授权策略', 'Default approval behavior for newly created threads')}</p>
                  </div>
                  <PermissionPicker
                    value={permission}
                    global
                    onChange={async permissionMode => {
                      try {
                        const result = await workMateRequest<{ permissionMode: PermissionMode }>(
                          '/api/v2/settings/default-permission-mode',
                          'PATCH',
                          { permissionMode }
                        );
                        setPermission(result.permissionMode);
                      } catch (err) {
                        setError((err as Error).message);
                      }
                    }}
                  />
                </div>

                <div className="dw-srow">
                  <div className="dw-srow-meta">
                    <span className="dw-srow-label">{L('每个对话最多同时运行的子任务', 'Concurrent subtasks per conversation')}</span>
                    <p className="dw-srow-hint">{L('限制单次并行派发给其他成员的任务数量', 'Maximum parallel delegations running at once')}</p>
                  </div>
                  <div className="dw-seg" role="group" aria-label={L('并发上限', 'Max concurrent subtasks')}>
                    {[1, 2, 3, 4, 5, 6].map(value => (
                      <button
                        key={value}
                        type="button"
                        className="dw-seg-btn"
                        aria-pressed={maxChildren === value}
                        onClick={() => {
                          void workMateRequest<{ maxConcurrent: number }>('/api/v2/settings/delegations', 'PATCH', {
                            maxConcurrent: value
                          })
                            .then(result => setMaxChildren(result.maxConcurrent))
                            .catch(err => setError(err.message));
                        }}
                      >
                        {value}
                      </button>
                    ))}
                  </div>
                </div>
              </section>

              <React.Suspense fallback={<div className="dw-skel h-28" />}>
                <ProjectSettings />
              </React.Suspense>

              <section className="dw-scard">
                <header className="dw-scard-hd">
                  <div className="dw-scard-hd-main">
                    <span className="dw-scard-icon"><Archive size={16} /></span>
                    <div>
                      <h2 className="dw-scard-title">{L('历史归档', 'Archives')}</h2>
                      <p className="dw-scard-desc">{L('查看旧版导出的只读归档记录', 'Read-only snapshots from legacy workspace exports')}</p>
                    </div>
                  </div>
                </header>
                {archives.length ? (
                  <div>
                    {archives.map(archive => (
                      <button
                        type="button"
                        className="settings-archive"
                        key={archive.id}
                        onClick={() => onArchive(archive.id)}
                      >
                        <span>{archive.name}</span>
                        <span className="text-xs text-muted-foreground">{L('查看', 'Open')}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="dw-sempty">
                    <Archive size={15} />
                    <span>{L('暂无历史归档', 'No archives')}</span>
                  </div>
                )}
              </section>

              {mobileFooter}

              <div className="dw-sbar">
                <p className="settings-version m-0 tabular-nums" title={buildId}>
                  DuolaWork · {buildId || '4.3'}
                </p>
                {onLogout && (
                  <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" onClick={() => void onLogout()}>
                    <LogOut size={13} />
                    <span>{L('退出', 'Sign out')}</span>
                  </button>
                )}
              </div>
            </div>
          ) : tab === 'mobile' ? (
            <React.Suspense
              fallback={
                <div className="settings-stack">
                  <div className="dw-skel h-40" />
                  <div className="dw-skel h-32" />
                </div>
              }
            >
              <div className="settings-stack">
                <Notifications />

                {!__DW_NATIVE_SHELL__ && (
                  <Pairing
                    embedded
                    onClose={close}
                    onManageDevices={() => document.getElementById('settings-devices')?.scrollIntoView({ block: 'start' })}
                  />
                )}

                <section id="settings-devices" className="dw-scard">
                  <header className="dw-scard-hd">
                    <div className="dw-scard-hd-main">
                      <span className="dw-scard-icon"><Smartphone size={16} /></span>
                      <div>
                        <h2 className="dw-scard-title">{L('已登录设备', 'Signed-in devices')}</h2>
                        <p className="dw-scard-desc">
                          {L('管理已授权连接此工作台的手机与网页会话', 'Manage mobile and browser sessions connected to this workbench')}
                        </p>
                      </div>
                    </div>
                  </header>
                  {sessions.length ? (
                    <div>
                      {sessions.map(session => (
                        <div key={session.id} className="settings-row dw-srow">
                          <div className="dw-srow-meta flex items-center gap-2 flex-wrap">
                            <span className="dw-srow-label">{session.deviceName}</span>
                            {session.current && (
                              <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                                {L('当前设备', 'Current device')}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="dw-btn dw-btn-outline dw-btn-sm"
                            onClick={async () => {
                              try {
                                const result = await workMateRequest<{ sessions: AuthSessionRecord[] }>(
                                  '/api/v2/auth/sessions/' + encodeURIComponent(session.id),
                                  'DELETE'
                                );
                                setSessions(result.sessions);
                              } catch (err) {
                                setError((err as Error).message);
                              }
                            }}
                          >
                            {L('下线', 'Revoke')}
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="dw-sempty">
                      <Smartphone size={15} />
                      <span>{L('暂无其他设备', 'No other devices')}</span>
                    </div>
                  )}
                </section>
              </div>
            </React.Suspense>
          ) : (
            children
          )}
        </div>
      </div>
    </section>
  );
}
