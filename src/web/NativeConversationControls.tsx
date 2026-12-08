import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  Check,
  ChevronDown,
  FolderOpen,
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
import { useI18n } from './lib/i18n.js';
import { MobileSheet } from './lib/mobile-sheet.js';
import { useViewCache, useViewData } from './view-cache.js';

import type { Workspace } from './WorkspaceDirectoryDialog.js';

const WorkspaceDirectoryDialog = lazy(() => import('./WorkspaceDirectoryDialog.js'));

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
  onWorkspace,
  desktop = false
}: {
  thread: ThreadRecord;
  workspaceAvailable: boolean;
  disabled: boolean;
  onWorkspace: (workspace: Workspace) => void;
  desktop?: boolean;
}) {
  const { L } = useI18n();
  const [workspaceOpen, setWorkspaceOpen] = useState(false);

  useEffect(() => { setWorkspaceOpen(false); }, [thread.id, thread.activeOwnerMemberId]);
  useEffect(()=> {
    const open=(event:Event)=>{if((event as CustomEvent).detail?.threadId===thread.id)setWorkspaceOpen(true);};
    window.addEventListener('duolawork:choose-workspace',open);
    return ()=>window.removeEventListener('duolawork:choose-workspace',open);
  },[thread.id]);

  return (
    <>
      {workspaceAvailable && (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={L('选择工作目录', 'Choose workspace')}
          disabled={disabled}
          title={thread.workspacePath??undefined}
          onClick={() => setWorkspaceOpen(true)}
          className={desktop ? 'comm-workspace-btn' : 'dw-btn dw-btn-ghost dw-btn-icon'}
        >
          <FolderOpen size={desktop ? 12 : 19} aria-hidden="true" />
          {desktop && <span>{thread.workspace?.targetHostLabel} · {thread.workspacePath?.split(/[/\\]/).filter(Boolean).at(-1) || L('空白空间', 'Blank workspace')}{thread.workspace?.isMate ? thread.workspace.source==='inherited_main' ? L(' · 跟随',' · Following') : L(' · 独立',' · Independent') : ''}</span>}
        </button>
      )}

      {workspaceOpen && (
        <Suspense fallback={null}>
          <WorkspaceDirectoryDialog thread={thread} onWorkspace={onWorkspace} onClose={() => setWorkspaceOpen(false)} />
        </Suspense>
      )}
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
