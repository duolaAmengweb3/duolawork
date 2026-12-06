import React, { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import {Menu,MenuTrigger,MenuPopup,MenuItem} from './components/ui/menu.js';
import { PermissionPicker } from './PermissionPicker.js';
import { useI18n } from './lib/i18n.js';
import { workMateRequest } from './WorkMatePanel.js';
import type { AuthSessionRecord, PermissionMode, SettingsTab } from '../shared/types.js';
const ProjectSettings=React.lazy(()=>import('./ProjectSettings.js'));
const Notifications = React.lazy(() => import('./SettingsNotifications.js'));
const Pairing = React.lazy(() => import('./ConnectPhoneModal.js'));
declare const __DW_NATIVE_SHELL__: boolean;

export default function SettingsPage({ tab, onTab, close, dark, toggleTheme, buildId, archives, onArchive, children, mobileFooter, onLogout }:
  { tab: SettingsTab; onTab: (tab: SettingsTab) => void; close: () => void; dark: boolean; toggleTheme: () => void; buildId: string;
    archives: { id: string; name: string }[]; onArchive: (id: string) => void; children: React.ReactNode; mobileFooter?: React.ReactNode;
    onLogout?: () => Promise<void> }) {
  const { locale, toggleLocale, L } = useI18n();
  const [permission, setPermission] = useState<PermissionMode>('full_access');
  const [sessions, setSessions] = useState<AuthSessionRecord[]>([]);
  const [error, setError] = useState('');
  const [stopOnQuit, setStopOnQuit] = useState(false);
  const [maxChildren,setMaxChildren]=useState(3);
  const labels: [SettingsTab, string][] = [['general', L('常规', 'General')], ['members', L('成员与节点', 'Members & nodes')],
    ['connectors', L('连接器', 'Connectors')], ['vault', L('凭证', 'Credentials')], ['schedules', L('定时任务', 'Schedules')], ['mobile', L('手机与通知', 'Mobile & notifications')]];
  useEffect(() => {
    if (tab === 'general') void workMateRequest<{ permissionMode: PermissionMode }>('/api/v2/settings/default-permission-mode')
      .then(value => setPermission(value.permissionMode)).catch(error => setError(error.message));
    if(tab==='general')void workMateRequest<{maxConcurrent:number}>('/api/v2/settings/delegations').then(value=>setMaxChildren(value.maxConcurrent)).catch(error=>setError(error.message));
    if (tab === 'general') void workMateRequest<{ stopOnQuit: boolean }>('/api/v2/settings/desktop')
      .then(value => setStopOnQuit(value.stopOnQuit)).catch(error => setError(error.message));
    if (tab === 'mobile') void workMateRequest<{ sessions: AuthSessionRecord[] }>('/api/v2/auth/sessions')
      .then(value => setSessions(value.sessions)).catch(error => setError(error.message));
  }, [tab]);
  return <section className="settings-page" aria-label={L('设置', 'Settings')}>
    <header className="settings-heading"><button className="dw-btn dw-btn-ghost" onClick={close} aria-label={L('返回对话', 'Back to chat')}><ArrowLeft size={18}/></button><h1>{L('设置', 'Settings')}</h1></header>
    <div className="settings-layout">
      <nav className="settings-tabs" aria-label={L('设置分类', 'Settings categories')}>
        {labels.map(([id, label]) => <button key={id} type="button" data-testid={'settings-tab-' + id} aria-current={tab === id ? 'page' : undefined}
          onClick={() => { setError(''); onTab(id); }}>{label}</button>)}
      </nav>
      <div className="settings-content" key={tab}>
        {error && <p role="alert">{error}</p>}
        {tab === 'general' ? <div className="settings-general">
          <div className="settings-row"><strong>{L('外观', 'Appearance')}</strong><button className="dw-btn" onClick={toggleTheme}>{dark ? L('深色', 'Dark') : L('浅色', 'Light')}</button></div>
          <div className="settings-row"><strong>{L('语言', 'Language')}</strong><button className="dw-btn" data-testid="locale-toggle" onClick={toggleLocale}>{locale === 'zh' ? '中文' : 'English'}</button></div>
          {!__DW_NATIVE_SHELL__ && <div className="settings-row"><label htmlFor="stop-background">{L('退出应用时同时停止空闲后台', 'Stop idle background service when quitting')}</label>
            <input id="stop-background" type="checkbox" checked={stopOnQuit} onChange={async event => {
              try { const result = await workMateRequest<{ stopOnQuit: boolean }>('/api/v2/settings/desktop', 'PATCH', { stopOnQuit: event.target.checked }); setStopOnQuit(result.stopOnQuit); }
              catch (error) { setError((error as Error).message); }
            }}/></div>}
          <div className="settings-row"><strong>{L('新对话默认权限', 'New conversation permissions')}</strong>
            <PermissionPicker value={permission} global onChange={async permissionMode => {
              try { const result = await workMateRequest<{ permissionMode: PermissionMode }>('/api/v2/settings/default-permission-mode', 'PATCH', { permissionMode }); setPermission(result.permissionMode); }
              catch (error) { setError((error as Error).message); }
            }}/></div>
          <div className="settings-row"><strong>{L('每个对话最多同时运行的子任务','Concurrent subtasks per conversation')}</strong><Menu><MenuTrigger render={<button className="dw-btn dw-btn-outline">{maxChildren}</button>}/><MenuPopup>{[1,2,3,4,5,6].map(value=><MenuItem key={value} onClick={()=>{void workMateRequest<{maxConcurrent:number}>('/api/v2/settings/delegations','PATCH',{maxConcurrent:value}).then(result=>setMaxChildren(result.maxConcurrent)).catch(error=>setError(error.message));}}>{value}</MenuItem>)}</MenuPopup></Menu></div>
          <React.Suspense fallback={null}><ProjectSettings/></React.Suspense>
          <section><h2>{L('历史归档', 'Archives')}</h2>{archives.length ? archives.map(archive =>
            <button type="button" className="settings-archive" key={archive.id} onClick={() => onArchive(archive.id)}>{archive.name}</button>) : <p>{L('暂无历史归档', 'No archives')}</p>}</section>
          <p className="settings-version" title={buildId}>DuolaWork · {buildId || '4.0'}</p>
          {mobileFooter}
          {onLogout && <button className="dw-btn" onClick={() => void onLogout()}>{L('退出', 'Sign out')}</button>}
        </div> : tab === 'mobile' ? <React.Suspense fallback={null}>
          {!__DW_NATIVE_SHELL__ && <Pairing embedded onClose={close} onManageDevices={() => document.getElementById('settings-devices')?.scrollIntoView({ block: 'start' })}/>}
          <section className="settings-section"><h2>{L('通知设置', 'Notifications')}</h2><Notifications/></section>
          <section id="settings-devices" className="settings-section"><h2>{L('已登录设备', 'Signed-in devices')}</h2>
            {sessions.length ? sessions.map(session => <div key={session.id} className="settings-row">
              <span>{session.deviceName}{session.current ? L(' · 当前设备', ' · Current device') : ''}</span>
              <button type="button" className="dw-btn" onClick={async () => {
                try { const result = await workMateRequest<{ sessions: AuthSessionRecord[] }>('/api/v2/auth/sessions/' + encodeURIComponent(session.id), 'DELETE'); setSessions(result.sessions); }
                catch (error) { setError((error as Error).message); }
              }}>{L('下线', 'Revoke')}</button>
            </div>) : <p>{L('暂无其他设备', 'No other devices')}</p>}
          </section>
        </React.Suspense> : children}
      </div>
    </div>
  </section>;
}
