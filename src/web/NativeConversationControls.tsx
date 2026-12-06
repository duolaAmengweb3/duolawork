import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Home,
  Shield,
  SlidersHorizontal,
  Users
} from 'lucide-react';
import {
  permissionModes,
  supportsMemberPermissionMode,
  type MemberRecord,
  type ModelCatalog,
  type ModelPreference,
  type PermissionMode,
  type ThreadRecord
} from '../shared/types.js';
import { AgentAvatar } from './AgentAvatar.js';
import { Button } from './components/ui/button.js';
import { Spinner } from './components/ui/spinner.js';
import { useI18n } from './lib/i18n.js';
import { MobileSheet } from './lib/mobile-sheet.js';
import { useViewCache } from './view-cache.js';

type Directory = { path: string; home: string; parent: string | null; entries: { name: string; path: string }[] };
type Workspace = Pick<ThreadRecord, 'workspacePath' | 'workspaceNodeId'>;
type ConfigView = { catalog: ModelCatalog; preference: ModelPreference | null };

const strengthNamesZh: Record<string, string> = {
  '': '默认',
  none: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
  ultra: '极高',
  auto: '自动'
};
const strengthNamesEn: Record<string, string> = {
  '': 'Default',
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
  ultra: 'Ultra',
  auto: 'Auto'
};

function effortLabel(effort: string, locale: 'zh' | 'en' = 'zh') {
  const map = locale === 'en' ? strengthNamesEn : strengthNamesZh;
  return map[effort.toLowerCase()] ?? effort;
}

export function NativeWorkspaceAction({
  thread,
  workspaceAvailable,
  disabled,
  onWorkspace
}: {
  thread: ThreadRecord;
  workspaceAvailable: boolean;
  disabled: boolean;
  onWorkspace: (workspace: Workspace) => void;
}) {
  const { L } = useI18n();
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [directory, setDirectory] = useState<Directory>();
  const [target, setTarget] = useState<string>();
  const [dirLoading, setDirLoading] = useState(false);
  const [savingDir, setSavingDir] = useState(false);
  const [dirError, setDirError] = useState('');
  const [dirRetry, setDirRetry] = useState(0);
  const workspaceEndpoint = '/api/v2/threads/' + encodeURIComponent(thread.id) + '/workspace-directory';

  useEffect(() => {
    setWorkspaceOpen(false);
  }, [thread.id]);

  useEffect(() => {
    if (!workspaceOpen) {
      setTarget(undefined);
      setDirError('');
      return;
    }
    const request = new AbortController();
    setDirLoading(true);
    setDirError('');
    void fetch(workspaceEndpoint + (target ? '?path=' + encodeURIComponent(target) : ''), { signal: request.signal })
      .then(async response => {
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.message || L('无法打开目录，请重试。', 'Could not open this folder.'));
        if (!request.signal.aborted) setDirectory(result as Directory);
      })
      .catch(cause => {
        if (!request.signal.aborted) setDirError((cause as Error).message);
      })
      .finally(() => {
        if (!request.signal.aborted) setDirLoading(false);
      });
    return () => request.abort();
  }, [workspaceOpen, workspaceEndpoint, target, dirRetry, L]);

  const navigateFolder = (next: string) => {
    if (next === target) return;
    setDirLoading(true);
    setTarget(next);
  };

  const saveWorkspace = async () => {
    if (!directory || dirLoading || savingDir || dirError) return;
    setSavingDir(true);
    setDirError('');
    try {
      const response = await fetch(workspaceEndpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: directory.path, memberId: thread.activeOwnerMemberId })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || L('未能保存目录，请重试。', 'Could not save this folder.'));
      onWorkspace(result as Workspace);
      setWorkspaceOpen(false);
    } catch (cause) {
      setDirError((cause as Error).message);
    } finally {
      setSavingDir(false);
    }
  };

  return (
    <>
      {workspaceAvailable && (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={L('选择工作目录', 'Choose workspace')}
          disabled={disabled}
          title={thread.workspacePath ?? L('选择工作目录', 'Choose workspace')}
          onClick={() => setWorkspaceOpen(true)}
          className="dw-btn dw-btn-ghost dw-btn-icon"
        >
          <FolderOpen size={19} aria-hidden="true" />
        </button>
      )}

      <MobileSheet
        open={workspaceOpen}
        onOpenChange={nextOpen => {
          if (!savingDir) setWorkspaceOpen(nextOpen);
        }}
        title={L('选择工作目录', 'Choose workspace')}
        closeLabel={L('关闭工作目录', 'Close workspace picker')}
        dismissible={!savingDir}
        footer={
          <Button
            type="button"
            size="lg"
            className="h-11 w-full rounded-xl text-[14.5px] font-semibold"
            disabled={!directory || dirLoading || savingDir || Boolean(dirError)}
            onClick={() => void saveWorkspace()}
          >
            {savingDir ? L('正在保存…', 'Saving…') : L('使用此目录', 'Use this folder')}
          </Button>
        }
      >
        <div className="space-y-3">
          <div className="rounded-xl bg-muted/75 px-3 py-2 font-mono text-[12px] leading-relaxed text-muted-foreground break-all">
            {directory?.path ?? L('选择运行当前成员的电脑上的文件夹。', 'Choose a folder on the computer running this member.')}
          </div>

          {directory && directory.path !== directory.home && (
            <div className="flex flex-wrap items-center gap-2">
              {directory.parent && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="rounded-lg"
                  disabled={dirLoading || savingDir}
                  onClick={() => navigateFolder(directory.parent!)}
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                  <span>{L('上一级', 'Parent folder')}</span>
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="rounded-lg"
                disabled={dirLoading || savingDir}
                onClick={() => navigateFolder(directory.home)}
              >
                <Home className="size-3.5" aria-hidden="true" />
                <span>{L('主文件夹', 'Home folder')}</span>
              </Button>
            </div>
          )}

          {dirError && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-destructive/20 bg-destructive/8 px-3.5 py-2.5 text-[12.5px] text-destructive-foreground">
              <p className="m-0 min-w-0 flex-1 break-words" role="alert">{dirError}</p>
              <Button type="button" variant="ghost" size="xs" onClick={() => setDirRetry(v => v + 1)}>
                {L('重试', 'Retry')}
              </Button>
            </div>
          )}

          {dirLoading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-muted-foreground" role="status">
              <Spinner className="size-4" />
              <span>{L('正在读取目录…', 'Loading folders…')}</span>
            </div>
          ) : directory ? (
            <ul
              className="m-0 list-none divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card p-0"
              key={directory.path}
              aria-label={L('子目录', 'Subfolders')}
            >
              {directory.entries.map(entry => (
                <li key={entry.path}>
                  <button
                    type="button"
                    aria-label={entry.name}
                    disabled={savingDir}
                    onClick={() => navigateFolder(entry.path)}
                    className="flex w-full items-center gap-3 px-3.5 py-3 text-left text-[14px] text-foreground transition-colors hover:bg-accent active:bg-accent"
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-warning/12 text-warning-foreground">
                      <FolderOpen className="size-4" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </button>
                </li>
              ))}
              {!directory.entries.length && (
                <li className="px-4 py-8 text-center text-[13px] text-muted-foreground">
                  {L('这里没有子目录', 'No subfolders here')}
                </li>
              )}
            </ul>
          ) : null}
        </div>
      </MobileSheet>
    </>
  );
}

export function NativeComposerPicker({
  thread,
  members,
  ownerName,
  ownerDriver,
  switching,
  permissionMode,
  controlsEnabled,
  inferenceSupported,
  onSwitch,
  onPermissionChange
}: {
  thread: ThreadRecord;
  members: MemberRecord[];
  ownerName: string;
  ownerDriver?: string;
  switching: boolean;
  permissionMode: PermissionMode;
  controlsEnabled: boolean;
  inferenceSupported: boolean;
  onSwitch: (memberId: string) => void;
  onPermissionChange: (mode: PermissionMode) => void;
}) {
  const { locale, L } = useI18n();
  const views = useViewCache();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [thread.id]);

  const current = members.find(member => member.id === thread.activeOwnerMemberId);
  const perModel = String(ownerDriver) === 'acp-stdio';
  const inferenceUrl =
    '/api/v2/threads/' +
    encodeURIComponent(thread.id) +
    '/members/' +
    encodeURIComponent(thread.activeOwnerMemberId) +
    '/inference';
  const menuKey = inferenceUrl + '?catalog=1';
  const catalogFor = (id?: string) => menuKey + (perModel && id ? '&model=' + encodeURIComponent(id) : '');

  const [savedPref, setSavedPref] = useState<ModelPreference | null>(
    () => (inferenceSupported ? views.peek<{ preference: ModelPreference | null }>(inferenceUrl)?.preference ?? null : null)
  );
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [inferenceBusy, setInferenceBusy] = useState(false);
  const [inferenceSaving, setInferenceSaving] = useState(false);
  const [inferenceError, setInferenceError] = useState('');
  const inferenceReq = useRef(0);

  useEffect(() => {
    setCatalog(null);
    setModel('');
    setEffort('');
    setInferenceError('');
    if (!inferenceSupported) {
      setSavedPref(null);
      return;
    }
    const peeked = views.peek<{ preference: ModelPreference | null }>(inferenceUrl)?.preference ?? null;
    setSavedPref(peeked);
    let active = true;
    const seq = ++inferenceReq.current;
    void views
      .json<{ preference: ModelPreference | null }>(inferenceUrl, 15000)
      .then(data => {
        if (active && seq === inferenceReq.current) setSavedPref(data.preference);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [inferenceUrl, inferenceSupported, views]);

  const loadInference = async (targetModelId?: string, retry = false) => {
    if (!inferenceSupported) return null;
    const seq = ++inferenceReq.current;
    const key = catalogFor(
      targetModelId ??
        (perModel ? views.peek<{ preference: ModelPreference | null }>(inferenceUrl)?.preference?.model : undefined)
    );
    const cached = views.peek<ConfigView>(key);
    const preference = views.peek<{ preference: ModelPreference | null }>(inferenceUrl)?.preference;
    const show = (data: ConfigView) => {
      const pref = preference === undefined ? data.preference : preference;
      const requested = targetModelId ?? pref?.model ?? data.catalog.defaultModel;
      const item = data.catalog.models.find(m => m.id === requested) ?? data.catalog.models[0];
      setCatalog(data.catalog);
      setModel(item?.id ?? '');
      setSavedPref(pref);
      setEffort(
        item && pref?.model === item.id && item.efforts.includes(pref.effort || '')
          ? pref.effort!
          : (item?.defaultEffort ?? '')
      );
      return { item, data };
    };
    if (cached) show(cached);
    setInferenceBusy(!cached);
    setInferenceError('');
    if (retry) views.invalidate(key);
    try {
      const data = await views.json<ConfigView>(key, 120000);
      if (seq !== inferenceReq.current) return null;
      return show(data);
    } catch {
      if (seq === inferenceReq.current) {
        setInferenceError(L('暂时无法读取模型列表', 'Unable to load models'));
      }
      return null;
    } finally {
      if (seq === inferenceReq.current) setInferenceBusy(false);
    }
  };

  useEffect(() => {
    if (open && inferenceSupported) {
      void loadInference();
    }
  }, [open, inferenceSupported, thread.activeOwnerMemberId]);

  const saveInference = async (nextModel: string, nextEffort: string) => {
    setInferenceSaving(true);
    setInferenceError('');
    try {
      const response = await fetch(inferenceUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: nextModel, effort: nextEffort || null })
      });
      if (!response.ok) throw new Error();
      const { preference } = await response.json();
      views.put(inferenceUrl, { preference });
      if (catalog) {
        const result = { catalog, preference };
        views.put(menuKey, result);
        views.put(catalogFor(nextModel), result);
      }
      setSavedPref(preference);
      setModel(nextModel);
      setEffort(nextEffort);
    } catch {
      setInferenceError(L('模型设置未保存，请重试', 'Could not save model settings'));
    } finally {
      setInferenceSaving(false);
    }
  };

  const candidates = current ? [current, ...members.filter(member => member.id !== current.id)] : members;
  const selectedModelItem = catalog?.models.find(m => m.id === model);
  const permissionLabels: Record<PermissionMode, string> = {
    auto_accept_edits: L('自动编辑，命令先确认', 'Auto edits, ask before commands'),
    full_access: L('全自动', 'Full access'),
    approval_required: L('先问我', 'Ask first'),
    read_only: L('只读', 'Read only')
  };

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        disabled={switching || !members.length}
        aria-label={L(`切换成员，当前为 ${ownerName}`, `Switch member, currently ${ownerName}`)}
        title={savedPref?.model ? `${ownerName} · ${savedPref.model}` : ownerName}
        onClick={() => setOpen(true)}
        className="phone-composer-model-btn"
      >
        <AgentAvatar small name={ownerName} platformId={current?.platformId} status={current?.status} />
        <ChevronDown size={13} aria-hidden="true" />
      </button>

      <MobileSheet
        open={open}
        onOpenChange={setOpen}
        title={L('模型与成员', 'Model & Agent')}
        closeLabel={L('关闭模型与成员', 'Close model and agent picker')}
      >
        <div className="space-y-4">
          {inferenceSupported && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-muted-foreground">
                  <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                  <span>{L('模型与推理强度', 'Model & Reasoning')}</span>
                </div>
                {inferenceSaving ? (
                  <span className="inline-flex items-center gap-1 text-[11.5px] text-muted-foreground">
                    <Spinner className="size-3" />
                    <span>{L('保存中…', 'Saving…')}</span>
                  </span>
                ) : savedPref?.model ? (
                  <span className="truncate font-mono text-[11.5px] text-muted-foreground">{savedPref.model}</span>
                ) : null}
              </div>

              {inferenceBusy && !catalog ? (
                <div className="flex items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-3 text-[13px] text-muted-foreground" role="status">
                  <Spinner className="size-3.5" />
                  <span>{L('正在读取模型…', 'Loading models…')}</span>
                </div>
              ) : inferenceError ? (
                <div className="flex items-center justify-between gap-2 rounded-2xl border border-destructive/20 bg-destructive/8 px-3.5 py-2.5 text-[12.5px] text-destructive-foreground" role="alert">
                  <span>{inferenceError}</span>
                  <Button type="button" variant="ghost" size="xs" onClick={() => void loadInference(model || undefined, true)}>
                    {L('重试', 'Retry')}
                  </Button>
                </div>
              ) : catalog && catalog.models.length > 0 ? (
                <div className="space-y-2.5">
                  <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
                    {catalog.models.map(item => {
                      const activeModel = item.id === model;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          disabled={inferenceBusy || inferenceSaving}
                          aria-pressed={activeModel}
                          onClick={async () => {
                            if (perModel) {
                              const loaded = await loadInference(item.id);
                              const nextEff = loaded?.item?.defaultEffort ?? '';
                              await saveInference(item.id, nextEff);
                            } else {
                              const nextEff = item.efforts.includes(effort) ? effort : (item.defaultEffort ?? '');
                              setModel(item.id);
                              setEffort(nextEff);
                              await saveInference(item.id, nextEff);
                            }
                          }}
                          className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13.5px] transition-colors hover:bg-accent active:bg-accent disabled:opacity-50"
                        >
                          <span className={activeModel ? 'truncate font-semibold text-foreground' : 'truncate font-normal text-foreground'}>
                            {item.label}
                          </span>
                          {activeModel && <Check className="size-4 shrink-0 text-primary" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>

                  {selectedModelItem && selectedModelItem.efforts.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="px-1 text-[11.5px] text-muted-foreground">{L('推理强度', 'Reasoning effort')}</div>
                      <div className="flex flex-wrap gap-1.5" role="group" aria-label={L('推理强度', 'Reasoning effort')}>
                        {(selectedModelItem.defaultEffort ? selectedModelItem.efforts : ['', ...selectedModelItem.efforts]).map(val => {
                          const activeEffort = val === effort;
                          return (
                            <button
                              key={val}
                              type="button"
                              disabled={inferenceBusy || inferenceSaving}
                              aria-pressed={activeEffort}
                              onClick={() => void saveInference(model, val)}
                              className={
                                activeEffort
                                  ? 'h-8 rounded-full border border-primary bg-primary px-3 text-[12px] font-medium text-primary-foreground transition'
                                  : 'h-8 rounded-full border border-border bg-card px-3 text-[12px] font-medium text-muted-foreground transition hover:text-foreground'
                              }
                            >
                              {effortLabel(val, locale)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              ) : catalog ? (
                <p className="m-0 rounded-2xl border border-border bg-card px-3.5 py-3 text-[12.5px] text-muted-foreground">
                  {L('此执行端自行管理模型', 'Managed automatically by runtime')}
                </p>
              ) : null}
            </div>
          )}

          {controlsEnabled && current && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 px-1 text-[12px] font-medium text-muted-foreground">
                <Shield className="size-3.5" aria-hidden="true" />
                <span>{L('对话权限', 'Permissions')}</span>
              </div>
              <div
                className="grid grid-cols-3 gap-1 rounded-xl bg-muted p-1"
                role="group"
                aria-label={L('对话权限', 'Conversation permissions')}
              >
                {permissionModes.map(mode => {
                  const supported = supportsMemberPermissionMode(current, mode);
                  const activeMode = permissionMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={!supported}
                      aria-pressed={activeMode}
                      onClick={() => onPermissionChange(mode)}
                      className={
                        activeMode
                          ? 'h-9 rounded-lg bg-card px-2 text-[12.5px] font-semibold text-foreground shadow-xs transition disabled:opacity-40'
                          : 'h-9 rounded-lg px-2 text-[12.5px] font-medium text-muted-foreground transition hover:text-foreground disabled:opacity-40'
                      }
                    >
                      {permissionLabels[mode]}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center gap-1.5 px-1 text-[12px] font-medium text-muted-foreground">
              <Users className="size-3.5" aria-hidden="true" />
              <span>{L('切换成员', 'Switch member')}</span>
            </div>
            <ul className="m-0 list-none divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card p-0">
              {candidates.map(member => {
                const isSelected = member.id === thread.activeOwnerMemberId;
                const memberOnline = member.status === 'ready' || member.status === 'busy';
                return (
                  <li key={member.id}>
                    <button
                      type="button"
                      aria-label={member.name}
                      aria-current={isSelected || undefined}
                      onClick={() => {
                        setOpen(false);
                        if (member.id !== thread.activeOwnerMemberId) onSwitch(member.id);
                      }}
                      className="flex w-full items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-accent active:bg-accent"
                    >
                      <AgentAvatar small name={member.name} platformId={member.platformId} status={member.status} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[14.5px] font-medium text-foreground">{member.name}</div>
                        <div className="mt-0.5 truncate text-[12px] text-muted-foreground">
                          {member.statusMessage || (memberOnline ? L('在线可用', 'Online') : L('离线', 'Offline'))}
                        </div>
                      </div>
                      {isSelected && <Check className="size-4.5 shrink-0 text-primary" aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </MobileSheet>
    </>
  );
}
