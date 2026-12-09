import { lazy, Suspense, useEffect, useState } from 'react';
import { FolderGit2, Plus, Trash2 } from 'lucide-react';
import type { MemberRecord, ProjectRecord, ProjectScriptConfig } from '../shared/types.js';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './components/ui/menu.js';
import { useI18n } from './lib/i18n.js';
import { workMateRequest } from './WorkMatePanel.js';

const WorkspaceProjectRoots = lazy(() =>
  import('./WorkspaceDirectoryDialog.js').then(module => ({ default: module.WorkspaceProjectRoots }))
);

export default function ProjectSettings() {
  const { L } = useI18n();
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [selected, setSelected] = useState('');
  const [edit, setEdit] = useState<ProjectRecord | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void workMateRequest<{ projects: ProjectRecord[]; members: MemberRecord[] }>('/api/v2/bootstrap')
      .then(result => {
        setProjects(result.projects.filter(p => p.id !== 'default'));
        setMembers(result.members);
      })
      .catch(e => setError(e.message));
  }, []);

  const save = async () => {
    if (!edit) return;
    setBusy(true);
    setError('');
    try {
      const result = await workMateRequest<{ project: ProjectRecord }>(
        '/api/v2/projects/' + encodeURIComponent(edit.id),
        'PATCH',
        edit
      );
      setProjects(current => current.map(p => (p.id === edit.id ? result.project : p)));
      setEdit(result.project);
      window.dispatchEvent(new Event('dw-projects-refresh'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const script = (id: string, patch: Partial<ProjectScriptConfig>) =>
    setEdit(current =>
      current && {
        ...current,
        scripts: current.scripts.map(s => (s.id === id ? { ...s, ...patch } : s))
      }
    );

  return (
    <section className="dw-scard project-settings">
      <header className="dw-scard-hd">
        <div className="dw-scard-hd-main">
          <span className="dw-scard-icon"><FolderGit2 size={16} /></span>
          <div>
            <h2 className="dw-scard-title">{L('项目设置', 'Project settings')}</h2>
            <p className="dw-scard-desc">
              {L('为单个代码仓库配置工作树、默认成员与自动启动脚本', 'Configure worktrees, default agents & scripts per project')}
            </p>
          </div>
        </div>
        <Menu>
          <MenuTrigger
            render={
              <button className="dw-btn dw-btn-outline dw-btn-sm">
                {projects.find(p => p.id === selected)?.title || L('选择项目', 'Choose a project')}
              </button>
            }
          />
          <MenuPopup>
            {projects.map(p => (
              <MenuItem
                key={p.id}
                onClick={() => {
                  setSelected(p.id);
                  setEdit(p);
                  setError('');
                }}
              >
                {p.title}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      </header>

      {edit ? (
        <form
          onSubmit={event => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="dw-scard-body">
            <p className="break-all text-muted-foreground text-xs m-0">{edit.workspaceRoot}</p>
            <Suspense fallback={null}>
              <WorkspaceProjectRoots projectId={edit.id} members={members} />
            </Suspense>
            <div className="dw-sgrid">
              <label className="dw-sfield">
                <span>{L('项目名称', 'Project name')}</span>
                <input
                  className="dw-input"
                  value={edit.title}
                  required
                  onChange={event => setEdit({ ...edit, title: event.target.value })}
                />
              </label>
              <label className="dw-sfield">
                <span>{L('默认模型（可留空）', 'Default model (optional)')}</span>
                <input
                  className="dw-input"
                  value={edit.defaultModel?.model ?? ''}
                  onChange={event =>
                    setEdit({
                      ...edit,
                      defaultModel: event.target.value.trim()
                        ? { model: event.target.value.trim(), effort: edit.defaultModel?.effort }
                        : null
                    })
                  }
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">{L('默认成员', 'Default agent')}</span>
              <Menu>
                <MenuTrigger
                  render={
                    <button type="button" className="dw-btn dw-btn-outline dw-btn-sm">
                      {members.find(m => m.id === edit.defaultMemberId)?.name || L('跟随当前选择', 'Use current selection')}
                    </button>
                  }
                />
                <MenuPopup>
                  <MenuItem onClick={() => setEdit({ ...edit, defaultMemberId: null })}>
                    {L('跟随当前选择', 'Use current selection')}
                  </MenuItem>
                  {members.map(m => (
                    <MenuItem key={m.id} onClick={() => setEdit({ ...edit, defaultMemberId: m.id })}>
                      {m.name}
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            </div>
          </div>

          <div className="dw-srow">
            <label htmlFor={`proj-wt-${edit.id}`} className="dw-srow-label">
              {L('新对话默认使用独立工作树', 'Use an isolated worktree for new conversations')}
            </label>
            <input
              id={`proj-wt-${edit.id}`}
              type="checkbox"
              className="dw-switch"
              checked={edit.defaultEnvMode === 'worktree'}
              onChange={event => setEdit({ ...edit, defaultEnvMode: event.target.checked ? 'worktree' : 'local' })}
            />
          </div>
          <div className="dw-srow">
            <label htmlFor={`proj-origin-${edit.id}`} className="dw-srow-label">
              {L('工作树从远端最新分支开始', 'Start worktrees from the latest remote branch')}
            </label>
            <input
              id={`proj-origin-${edit.id}`}
              type="checkbox"
              className="dw-switch"
              checked={edit.startFromOrigin}
              onChange={event => setEdit({ ...edit, startFromOrigin: event.target.checked })}
            />
          </div>
          <div className="dw-srow">
            <label htmlFor={`proj-pull-${edit.id}`} className="dw-srow-label">
              {L('在原目录新建对话前拉取远端改动', 'Pull remote changes before starting in the project folder')}
            </label>
            <input
              id={`proj-pull-${edit.id}`}
              type="checkbox"
              className="dw-switch"
              checked={edit.autoPull}
              onChange={event => setEdit({ ...edit, autoPull: event.target.checked })}
            />
          </div>

          <div className="dw-scard-body">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground m-0">{L('开发脚本', 'Development scripts')}</h3>
              <button
                className="dw-btn dw-btn-outline dw-btn-sm"
                type="button"
                onClick={() => setEdit({ ...edit, scripts: [...edit.scripts, { id: crypto.randomUUID(), name: '', command: '' }] })}
              >
                <Plus size={12} />
                <span>{L('添加脚本', 'Add script')}</span>
              </button>
            </div>

            {edit.scripts.map(item => (
              <div key={item.id} className="dw-script-card">
                <input
                  className="dw-input"
                  aria-label={L('脚本名称', 'Script name')}
                  value={item.name}
                  placeholder={L('名称', 'Name')}
                  required
                  onChange={event => script(item.id, { name: event.target.value })}
                />
                <textarea
                  className="dw-textarea"
                  aria-label={L('脚本命令', 'Script command')}
                  value={item.command}
                  placeholder="npm run dev"
                  required
                  onChange={event => script(item.id, { command: event.target.value })}
                />
                <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs">
                  {(['runOnWorktreeCreate', 'runOnSettle', 'stopOnSettle'] as const).map((field, index) => (
                    <label key={field} className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        className="dw-switch"
                        checked={Boolean(item[field])}
                        onChange={event => script(item.id, { [field]: event.target.checked })}
                      />
                      <span>
                        {[L('创建工作树时运行', 'Run on worktree creation'), L('PR 结束时运行', 'Run when PR settles'), L('PR 结束时停止', 'Stop when PR settles')][index]}
                      </span>
                    </label>
                  ))}
                </div>
                <div className="flex justify-end">
                  <button
                    className="dw-btn dw-btn-ghost dw-btn-sm text-destructive-foreground"
                    type="button"
                    onClick={() => setEdit({ ...edit, scripts: edit.scripts.filter(s => s.id !== item.id) })}
                  >
                    <Trash2 size={12} />
                    <span>{L('移除脚本', 'Remove script')}</span>
                  </button>
                </div>
              </div>
            ))}

            <div className="flex justify-end pt-1">
              <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy}>
                {busy ? L('正在保存…', 'Saving…') : L('保存项目设置', 'Save project settings')}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="dw-sempty">
          <FolderGit2 size={15} />
          <span>{projects.length ? L('在右上角选择一个项目进行配置', 'Choose a project above to configure') : L('暂无已添加的项目目录', 'No project directories yet')}</span>
        </div>
      )}

      {error && <p role="alert" className="workbench-tool-error px-4 pb-3">{error}</p>}
    </section>
  );
}
