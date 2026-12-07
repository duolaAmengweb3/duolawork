import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Home,
  Shield,
  SlidersHorizontal,
  Star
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
import { useViewCache, useViewData } from './view-cache.js';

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

export type ComposerMode = PermissionMode | 'plan';

const favoriteAgentsKey = 'dw2-favorite-agents';

export function ComposerSettings({
  thread, members, ownerName, ownerDriver, switching, controlsEnabled, inferenceSupported,
  running, native, nativeBack, onSwitch, onModeChange
}: {
  thread: ThreadRecord;
  members: MemberRecord[];
  ownerName: string;
  ownerDriver?: string;
  switching: boolean;
  controlsEnabled: boolean;
  inferenceSupported: boolean;
  running: boolean;
  native: boolean;
  nativeBack: RefObject<(() => void) | null>;
  onSwitch: (memberId: string) => Promise<void>;
  onModeChange: (mode: ComposerMode) => Promise<void>;
}) {
  const { locale, L } = useI18n();
  const views = useViewCache();
  const [open, setOpen] = useState(false);
  const [choosingMember, setChoosingMember] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [favoriteIds, setFavoriteIds] = useState<Set<string>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(favoriteAgentsKey) ?? '[]');
      if (Array.isArray(saved)) return new Set(saved.filter(id => typeof id === 'string'));
    } catch { /* Storage is optional. */ }
    return new Set();
  });
  const changing = useRef(false);
  const current = members.find(member => member.id === thread.activeOwnerMemberId);
  const orderedMembers = choosingMember ? [...members].sort((a, b) =>
    Number(favoriteIds.has(b.id)) - Number(favoriteIds.has(a.id))
  ) : members;
  const inferenceUrl = '/api/v2/threads/' + encodeURIComponent(thread.id) + '/members/' +
    encodeURIComponent(thread.activeOwnerMemberId) + '/inference';
  const baseCatalog = inferenceUrl + '?catalog=1';
  const perModel = ownerDriver === 'acp-stdio';
  const preference = useViewData<{ preference: ModelPreference | null }>(inferenceUrl, 15000, inferenceSupported);
  useEffect(() => { void preference.read().catch(() => {}); }, [preference.read]);
  const saved = inferenceSupported ? preference.data?.preference : null;
  const mode: ComposerMode = thread.interactionMode === 'plan' ? 'plan' : thread.permissionMode ?? 'full_access';
  const modeLabels: Record<ComposerMode, string> = {
    plan: L('Plan · 先出方案', 'Plan first'),
    full_access: L('全自动', 'Full access'),
    auto_accept_edits: L('自动编辑，命令先确认', 'Auto edits, ask before commands'),
    approval_required: L('关键操作先问我', 'Ask before key actions'),
    read_only: L('只读', 'Read only')
  };

  function setPanel(next: boolean) {
    if (!next && changing.current) return;
    setOpen(next);
    setChoosingMember(next);
    setError('');
  }

  function toggleFavorite(memberId: string) {
    const next = new Set(favoriteIds);
    if (next.has(memberId)) next.delete(memberId);
    else next.add(memberId);
    setFavoriteIds(next);
    try { localStorage.setItem(favoriteAgentsKey, JSON.stringify([...next])); } catch { /* Storage is optional. */ }
  }

  useLayoutEffect(() => {
    if (!open || !native) return;
    nativeBack.current = () => setPanel(false);
    return () => { nativeBack.current = null; };
  }, [open, native, nativeBack]);

  async function change(action: () => Promise<void>, failure: string) {
    if (changing.current || switching) return;
    changing.current = true;
    setPending(true);
    setError('');
    try {
      await action();
    } catch {
      setError(failure);
    } finally {
      changing.current = false;
      setPending(false);
    }
  }

  const modelLabel = saved?.model ? saved.model + (saved.effort ? ' · ' + effortLabel(saved.effort, locale) : '') : '';
  const label = L('Agent 设置', 'Agent settings');
  const summary = [ownerName, modelLabel, controlsEnabled ? modeLabels[mode] : ''].filter(Boolean).join(' · ');
  return (
    <>
      <button type="button" className={native ? 'phone-composer-model-btn' : 'composer-settings-trigger'}
        aria-label={label} aria-haspopup="dialog" aria-expanded={open} disabled={switching || !members.length}
        title={summary} aria-description={summary}
        data-plan={mode === 'plan' || undefined} onClick={() => setPanel(true)}>
        <AgentAvatar small name={ownerName} platformId={current?.platformId} status={current?.status} />
        {!native && <span className="composer-settings-summary">
          <strong>{ownerName}</strong>{modelLabel && <span className="composer-settings-model"> · {modelLabel}</span>}
        </span>}
        {mode === 'plan' && <span className="composer-settings-plan">Plan</span>}
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      <MobileSheet open={open} onOpenChange={setPanel} title={label} closeLabel={L('关闭 Agent 设置', 'Close agent settings')}
        className="composer-settings-sheet" dismissible={!pending}>
        <div className="space-y-4">
          <section aria-label={L('成员', 'Agent')} className="space-y-2">
            <button type="button" aria-expanded={choosingMember} aria-label={L('切换成员', 'Switch agent')}
              disabled={pending || switching} onClick={() => setChoosingMember(value => !value)}
              className="flex w-full items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left hover:bg-accent disabled:opacity-50">
              <AgentAvatar small name={ownerName} platformId={current?.platformId} status={current?.status} />
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{ownerName}</span>
              <ChevronDown size={15} className={choosingMember ? 'rotate-180' : undefined} aria-hidden="true" />
            </button>
            {choosingMember && <ul aria-label={L('可选成员', 'Available agents')}
              className="m-0 max-h-40 list-none divide-y divide-border overflow-y-auto rounded-xl border border-border bg-card p-0">
              {orderedMembers.map(member => {
                const isCurrent = member.id === current?.id;
                const isFavorite = favoriteIds.has(member.id);
                const status = member.statusMessage || (
                  member.status === 'ready' || member.status === 'busy' ? L('在线', 'Online') : L('离线', 'Offline')
                );
                return (
                  <li key={member.id} className="flex items-center gap-1 pr-1">
                    <button type="button" aria-label={member.name} aria-description={status}
                      aria-current={isCurrent || undefined} disabled={pending || switching}
                      onClick={() => {
                        if (isCurrent) setChoosingMember(false);
                        else void change(async () => {
                          await onSwitch(member.id);
                          setChoosingMember(false);
                        }, L('没有切换成功，请重试。', 'Could not switch agents. Try again.'));
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left text-sm hover:bg-accent">
                      <AgentAvatar small name={member.name} platformId={member.platformId} status={member.status} />
                      <span className="min-w-0 flex-1 truncate">{member.name}</span>
                      {isCurrent && <Check size={14} className="shrink-0 text-primary" aria-hidden="true" />}
                    </button>
                    <button type="button" aria-pressed={isFavorite}
                      aria-label={L(`收藏 ${member.name}`, `Favorite ${member.name}`)}
                      title={isFavorite ? L('取消收藏', 'Remove from favorites') : L('收藏', 'Add to favorites')}
                      onClick={() => toggleFavorite(member.id)}
                      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg hover:bg-accent ${isFavorite
                        ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
                      <Star size={16} fill={isFavorite ? 'currentColor' : 'none'} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>}
          </section>
          {switching ? <p role="status" className="text-xs text-muted-foreground">{L('正在切换成员…', 'Switching agent…')}</p> :
            open && inferenceSupported && <ComposerModelOptions key={inferenceUrl} inferenceUrl={inferenceUrl}
              baseCatalog={baseCatalog} perModel={perModel} saved={saved} pending={pending} change={change} />}
          {controlsEnabled && current && !switching && (
            <section className="space-y-2" aria-label={L('执行模式', 'Execution mode')}>
              <div className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
                <Shield size={14} aria-hidden="true" />{L('执行模式', 'Execution mode')}
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {(['plan', ...permissionModes] as const).map(option => (
                  <button key={option} type="button" aria-pressed={mode === option}
                    disabled={pending || running || !supportsMemberPermissionMode(current, option === 'plan' ? 'read_only' : option)}
                    onClick={() => {
                      if (option !== mode) void change(() => onModeChange(option),
                        L('执行模式未保存，请重试。', 'Could not save execution mode.'));
                    }}
                    className="composer-setting-option min-h-9 rounded-lg border border-border px-2 py-1.5 text-left text-xs hover:bg-accent disabled:opacity-45">
                    {modeLabels[option]}
                  </button>
                ))}
              </div>
              {mode === 'plan' && <p className="px-1 text-xs text-muted-foreground">
                {L('先只读调研，等你批准方案后再执行。', 'Research in read-only mode, then wait for your approval.')}
              </p>}
            </section>
          )}
          {error && <p role="alert" className="text-sm text-destructive-foreground">{error}</p>}
        </div>
      </MobileSheet>
    </>
  );
}

function ComposerModelOptions({
  inferenceUrl, baseCatalog, perModel, saved, pending, change
}: {
  inferenceUrl: string;
  baseCatalog: string;
  perModel: boolean;
  saved: ModelPreference | null | undefined;
  pending: boolean;
  change: (action: () => Promise<void>, failure: string) => Promise<void>;
}) {
  const { locale, L } = useI18n();
  const views = useViewCache();
  const requestedModel = saved?.model;
  const keyFor = (id?: string) => baseCatalog + (perModel && id ? '&model=' + encodeURIComponent(id) : '');
  const key = keyFor(requestedModel);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; data: ConfigView }>();
  const cached = views.peek<ConfigView>(key);
  const data = loaded?.key === key ? loaded.data : cached;
  const catalog = data?.catalog;
  const effective = saved === undefined ? data?.preference : saved;
  const selected = catalog?.models.find(item => item.id === (effective?.model ?? catalog.defaultModel)) ?? catalog?.models[0];
  const savedEffort = effective?.effort ?? '';
  const effort = selected && effective?.model === selected.id && selected.efforts.includes(savedEffort)
    ? savedEffort : selected?.defaultEffort ?? '';

  useEffect(() => {
    let active = true;
    setFailed(false);
    void views.json<ConfigView>(key, 120000).then(result => {
      if (active) setLoaded({ key, data: result });
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [views, key, retry]);

  async function save(modelId: string, nextEffort: string, nextCatalog: ModelCatalog) {
    const response = await fetch(inferenceUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, effort: nextEffort || null })
    });
    if (!response.ok) throw new Error('inference_save_failed');
    const { preference } = await response.json() as { preference: ModelPreference };
    const nextKey = keyFor(preference.model);
    const result = { catalog: nextCatalog, preference };
    views.put(nextKey, result);
    views.put(inferenceUrl, { preference });
    setLoaded({ key: nextKey, data: result });
  }

  function choose(modelId: string) {
    if (!catalog || modelId === selected?.id) return;
    void change(async () => {
      const next = perModel ? (await views.json<ConfigView>(keyFor(modelId), 120000)).catalog : catalog;
      const model = next.models.find(item => item.id === modelId);
      if (!model) throw new Error('selected_model_unavailable');
      await save(model.id, model.defaultEffort ?? '', next);
    }, L('模型未切换，请重试。', 'Could not change the model. Try again.'));
  }

  return (
    <section className="space-y-2" aria-label={L('模型与推理强度', 'Model and reasoning effort')}>
      <div className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
        <SlidersHorizontal size={14} aria-hidden="true" />{L('模型与推理强度', 'Model and reasoning effort')}
      </div>
      {failed && !catalog ? <div role="alert" className="flex items-center justify-between gap-2 text-sm text-destructive-foreground">
        {L('暂时无法读取模型列表', 'Unable to load models')}
        <Button type="button" variant="ghost" size="xs" onClick={() => { views.invalidate(key); setRetry(value => value + 1); }}>
          {L('重试', 'Retry')}
        </Button>
      </div> : !catalog ? <p role="status" className="text-xs text-muted-foreground">{L('正在读取模型…', 'Loading models…')}</p> :
        catalog.models.length === 0 ? <p className="text-xs text-muted-foreground">{L('由执行端自动选择模型', 'Model selected by the runtime')}</p> : (
          <>
            <div className="grid grid-cols-2 gap-1.5" role="group" aria-label={L('可选模型', 'Available models')}>
              {catalog.models.map(model => <button key={model.id} type="button" disabled={pending}
                aria-pressed={model.id === selected?.id} onClick={() => choose(model.id)}
                title={model.label}
                className="composer-setting-option flex min-h-10 min-w-0 items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-left text-sm hover:bg-accent">
                <span className="min-w-0 truncate">{model.label}</span>
                {model.id === selected?.id && <Check size={14} className="shrink-0 text-primary" aria-hidden="true" />}
              </button>)}
            </div>
            {selected && selected.efforts.length > 0 && (
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={L('推理强度', 'Reasoning effort')}>
                {(selected.defaultEffort ? selected.efforts : ['', ...selected.efforts]).map(value =>
                  <button key={value} type="button" aria-pressed={value === effort} disabled={pending}
                    onClick={() => void change(() => save(selected.id, value, catalog),
                      L('推理强度未保存，请重试。', 'Could not save reasoning effort.'))}
                    className="composer-setting-option min-h-8 rounded-full border border-border px-3 text-xs hover:bg-accent">
                    {effortLabel(value, locale)}
                  </button>)}
              </div>
            )}
          </>
        )}
    </section>
  );
}
