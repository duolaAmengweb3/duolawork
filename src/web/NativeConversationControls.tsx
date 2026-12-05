import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, FolderOpen, X } from 'lucide-react';
import type { MemberRecord, ThreadRecord } from '../shared/types.js';
import { AgentAvatar } from './AgentAvatar.js';
import { useI18n } from './lib/i18n.js';

type Directory = { path: string; home: string; parent: string | null; entries: { name: string; path: string }[] };
type Workspace = Pick<ThreadRecord, 'workspacePath' | 'workspaceNodeId'>;

function directoryName(path: string) {
  return path.split(/[/\\]/).filter(Boolean).at(-1) || path;
}

function WorkspaceSheet({ thread, close, onSave }: {
  thread: ThreadRecord;
  close: () => void;
  onSave: (workspace: Workspace) => void;
}) {
  const { L } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [directory, setDirectory] = useState<Directory>();
  const [target, setTarget] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const endpoint = '/api/v2/threads/' + encodeURIComponent(thread.id) + '/workspace-directory';

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setError('');
    void fetch(endpoint + (target ? '?path=' + encodeURIComponent(target) : ''), { signal: request.signal })
      .then(async response => {
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.message || L('无法打开目录，请重试。', 'Could not open this folder.'));
        if (!request.signal.aborted) setDirectory(result as Directory);
      })
      .catch(error => { if (!request.signal.aborted) setError(error.message); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [endpoint, target, retry, L]);

  const navigate = (next: string) => {
    if (next === target) return;
    setLoading(true);
    setTarget(next);
  };

  const save = async () => {
    if (!directory || loading || saving || error) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: directory.path, memberId: thread.activeOwnerMemberId })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || L('未能保存目录，请重试。', 'Could not save this folder.'));
      onSave(result as Workspace);
      dialog.current?.close();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog ref={dialog} className="mobile-compose-sheet phone-conversation-sheet" aria-labelledby="phone-workspace-heading"
      onClose={close} onCancel={event => { if (saving) event.preventDefault(); }}>
      <header className="mobile-sheet-heading">
        <h2 id="phone-workspace-heading">{L('选择工作目录', 'Choose workspace')}</h2>
        <button type="button" aria-label={L('关闭工作目录', 'Close workspace picker')} disabled={saving}
          onClick={() => dialog.current?.close()}><X size={20} /></button>
      </header>
      <p className="phone-workspace-path">
        {directory?.path ?? L('选择运行当前成员的电脑上的文件夹。', 'Choose a folder on the computer running this member.')}
      </p>
      {directory && directory.path !== directory.home && (
        <div className="phone-workspace-nav">
          {directory.parent && <button type="button" disabled={loading || saving}
            onClick={() => navigate(directory.parent!)}><ArrowLeft size={16} />{L('上一级', 'Parent folder')}</button>}
          <button type="button" disabled={loading || saving}
            onClick={() => navigate(directory.home)}>{L('主文件夹', 'Home folder')}</button>
        </div>
      )}
      {error && <div className="phone-workspace-error">
        <p role="alert">{error}</p>
        <button type="button" onClick={() => setRetry(value => value + 1)}>{L('重试', 'Retry')}</button>
      </div>}
      {loading ? <p role="status">{L('正在读取目录…', 'Loading folders…')}</p> : directory && (
        <ul className="phone-conversation-options" key={directory.path} aria-label={L('子目录', 'Subfolders')}>
          {directory.entries.map(entry => (
            <li key={entry.path}>
              <button type="button" disabled={saving} onClick={() => navigate(entry.path)}>
                <FolderOpen size={17} /><span>{entry.name}</span><ChevronRight size={16} />
              </button>
            </li>
          ))}
          {!directory.entries.length && <li className="phone-workspace-path">{L('这里没有子目录', 'No subfolders here')}</li>}
        </ul>
      )}
      <button type="button" className="phone-workspace-commit" disabled={!directory || loading || saving || Boolean(error)}
        onClick={() => void save()}>{saving ? L('正在保存…', 'Saving…') : L('使用此目录', 'Use this folder')}</button>
    </dialog>
  );
}

export function NativeConversationControls({
  thread, members, ownerName, statusText, statusClass, switching, workspaceAvailable, onSwitch, onWorkspace
}: {
  thread: ThreadRecord;
  members: MemberRecord[];
  ownerName: string;
  statusText: string;
  statusClass: string;
  switching: boolean;
  workspaceAvailable: boolean;
  onSwitch: (memberId: string) => void;
  onWorkspace: (workspace: Workspace) => void;
}) {
  const { L } = useI18n();
  const memberSheet = useRef<HTMLDialogElement>(null);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const current = members.find(member => member.id === thread.activeOwnerMemberId);
  const candidates = current ? [current, ...members.filter(member => member.id !== current.id)] : members;

  return (
    <div className="phone-conversation-controls">
      <button type="button" aria-haspopup="dialog" disabled={switching || !members.length}
        aria-label={L(`切换成员，当前为 ${ownerName}`, `Switch member, currently ${ownerName}`)}
        onClick={() => memberSheet.current?.showModal()}>
        <span className={`inline-availability ${statusClass}`} title={statusText} />
        <span>{switching ? L('切换中…', 'Switching…') : ownerName}</span>
        <ChevronDown size={13} />
      </button>
      {workspaceAvailable && (
        <button type="button" aria-haspopup="dialog" aria-label={L('选择工作目录', 'Choose workspace')} disabled={switching}
          title={thread.workspacePath ?? undefined} onClick={() => setWorkspaceOpen(true)}>
          <FolderOpen size={14} />
          <span>{thread.workspacePath ? directoryName(thread.workspacePath) : L('选目录', 'Choose folder')}</span>
        </button>
      )}
      <dialog ref={memberSheet} className="mobile-compose-sheet phone-conversation-sheet" aria-labelledby="phone-member-heading">
        <header className="mobile-sheet-heading">
          <h2 id="phone-member-heading">{L('切换成员', 'Switch member')}</h2>
          <button type="button" aria-label={L('关闭成员选择', 'Close member picker')}
            onClick={() => memberSheet.current?.close()}><X size={20} /></button>
        </header>
        <ul className="phone-conversation-options">
          {candidates.map(member => (
            <li key={member.id}>
              <button type="button" aria-label={member.name} aria-current={member.id === thread.activeOwnerMemberId || undefined}
                onClick={() => {
                  memberSheet.current?.close();
                  onSwitch(member.id);
                }}>
                <AgentAvatar small name={member.name} platformId={member.platformId} status={member.status} />
                <span>{member.name}</span>
                {member.id === thread.activeOwnerMemberId && <Check size={17} />}
              </button>
            </li>
          ))}
        </ul>
      </dialog>
      {workspaceOpen && <WorkspaceSheet thread={thread} onSave={onWorkspace} close={() => setWorkspaceOpen(false)} />}
    </div>
  );
}
