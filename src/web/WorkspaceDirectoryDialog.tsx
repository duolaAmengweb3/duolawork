import { useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, FolderOpen, Home } from 'lucide-react';
import type { ThreadRecord } from '../shared/types.js';
import { Button } from './components/ui/button.js';
import { Spinner } from './components/ui/spinner.js';
import { useI18n } from './lib/i18n.js';
import { MobileSheet } from './lib/mobile-sheet.js';

type Directory = { path: string; home: string; roots?: string[]; parent: string | null; entries: { name: string; path: string }[] };
export type Workspace = Pick<ThreadRecord, 'workspacePath' | 'workspaceNodeId'> & { threadId?: string };

export default function WorkspaceDirectoryDialog({ thread, onWorkspace, onClose }: {
  thread: ThreadRecord;
  onWorkspace: (workspace: Workspace) => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const [directory, setDirectory] = useState<Directory>();
  const [target, setTarget] = useState<string>();
  const [dirLoading, setDirLoading] = useState(false);
  const [savingDir, setSavingDir] = useState(false);
  const [dirError, setDirError] = useState('');
  const [dirRetry, setDirRetry] = useState(0);
  const workspaceEndpoint = '/api/v2/threads/' + encodeURIComponent(thread.id) + '/workspace-directory';

  useEffect(() => {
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
  }, [workspaceEndpoint, target, dirRetry, L]);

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
      onClose();
    } catch (cause) {
      setDirError((cause as Error).message);
    } finally {
      setSavingDir(false);
    }
  };

  return (
    <MobileSheet
      open
      className="workspace-directory-sheet"
      onOpenChange={nextOpen => {
        if (!savingDir && !nextOpen) onClose();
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
        {directory?.roots && directory.roots.length > 1 && (
          <label className="block space-y-1.5 text-[13px] text-muted-foreground">
            <span>{L('项目根目录', 'Workspace root')}</span>
            <select
              className="h-10 w-full rounded-lg border border-border bg-card px-3 text-foreground"
              value={directory.home}
              disabled={dirLoading || savingDir}
              onChange={event => navigateFolder(event.target.value)}
            >
              {directory.roots.map(root => <option key={root} value={root}>{root}</option>)}
            </select>
          </label>
        )}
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
              <span>{L('根目录', 'Root folder')}</span>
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
  );
}
