export { NodeWorkspaceRoots } from './NodeWorkspaceRoots.js';
declare const __DW_NATIVE_SHELL__: boolean;
import { Menu, MenuTrigger, MenuPopup, MenuItem } from './components/ui/menu.js';
import { useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, FolderOpen, Home, Plus } from 'lucide-react';
import type { MemberRecord, ResolvedThreadWorkspace, ThreadRecord } from '../shared/types.js';
import { Button } from './components/ui/button.js';
import { Spinner } from './components/ui/spinner.js';
import { useI18n } from './lib/i18n.js';
import { MobileSheet } from './lib/mobile-sheet.js';

type Directory = {
  path: string; home: string; roots?: string[]; parent: string | null;
  hostKey?: string; hostLabel?: string; canCreateFolder?: boolean; accessible?:boolean;
  entries: { name: string; path: string; accessible?: boolean }[];
};
export type Workspace = Pick<ThreadRecord, 'workspacePath' | 'workspaceNodeId'> & Partial<ResolvedThreadWorkspace>;

export default function WorkspaceDirectoryDialog({ thread, onWorkspace, onClose }: {
  thread: ThreadRecord;
  onWorkspace: (workspace: Workspace) => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const [directory, setDirectory] = useState<Directory>();
  const [target, setTarget] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [folderName, setFolderName] = useState('');
  const [creating, setCreating] = useState(false);
  const [alsoBindProject, setAlsoBindProject] = useState(false);
  const endpoint = '/api/v2/threads/' + encodeURIComponent(thread.id) + '/workspace-directory';
  const workspace = thread.workspace;
  const hostKey = directory?.hostKey ?? workspace?.targetHostKey;
  const hostLabel = directory?.hostLabel ?? workspace?.targetHostLabel ?? L('执行电脑', 'Execution computer');
  const navigate = (next: string) => {
    setLoading(true);
    setCreating(false);
    if (next === target) setRetry(value=>value+1);
    setTarget(next);
  };

  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setError('');
    void fetch(endpoint + (target === undefined ? '' : '?path=' + encodeURIComponent(target)), { signal: request.signal })
      .then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || result.error || L('无法打开目录', 'Could not open folder'));
        if (!request.signal.aborted) setDirectory(result as Directory);
      })
      .catch(cause => { if (!request.signal.aborted) setError((cause as Error).message); })
      .finally(() => { if (!request.signal.aborted) setLoading(false); });
    return () => request.abort();
  }, [endpoint, thread.activeOwnerMemberId, target, retry, L]);

  const change = async (mode: 'bound' | 'unbound' | 'inherit') => {
    if (saving || mode === 'bound' && (!directory || loading || error)) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch(endpoint, {method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({memberId:thread.activeOwnerMemberId,hostKey,mode,path:mode==='bound'?directory?.path:undefined,alsoBindProject})});
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || L('未能保存目录', 'Could not save folder'));
      onWorkspace(result as Workspace);
      onClose();
    } catch (cause) { setError((cause as Error).message); }
    finally { setSaving(false); }
  };

  const createFolder = async () => {
    if (!directory || !folderName.trim() || saving || loading) return;
    setSaving(true);
    setError('');
    try {
      const response = await fetch(endpoint+'/mkdir',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({memberId:thread.activeOwnerMemberId,hostKey,parentPath:directory.path,name:folderName.trim()})});
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || L('未能创建文件夹', 'Could not create folder'));
      navigate(result.path);
      setCreating(false);
      setFolderName('');
    } catch (cause) { setError((cause as Error).message); }
    finally { setSaving(false); }
  };

  const chooseNativeFolder = async () => {
    try {
      const response = await fetch('/api/v2/desktop/choose-directory',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({defaultPath:directory?.path})});
      const result = await response.json();
      if (result.path) navigate(result.path);
    } catch (cause) { setError((cause as Error).message); }
  };

  return (
    <MobileSheet open className="workspace-directory-sheet" onOpenChange={open=>{if(!saving&&!open)onClose();}}
      title={L('选择工作目录', 'Choose workspace')+' · '+hostLabel}
      closeLabel={L('关闭工作目录', 'Close workspace picker')} dismissible={!saving}
      footer={<Button type="button" size="lg" className="h-11 w-full rounded-xl text-[14.5px] font-semibold"
        disabled={!directory||loading||saving||Boolean(error)||directory.accessible===false} onClick={()=>void change('bound')}>
        {saving?L('正在保存…','Saving…'):L('使用此目录','Use this folder')}
      </Button>}
    >
      <div className="min-w-0 space-y-3">
        {workspace?.isMate && <p className="m-0 text-[13px] text-muted-foreground">
          {workspace.source==='inherited_main'?L('跟随主会话，单独选择后仅对这个 Mate 生效。','Following the main conversation. Choosing a folder affects this Mate.')
            :L('这个 Mate 使用独立工作区。','This Mate has its own workspace.')}
        </p>}
        {directory?.roots && directory.roots.length > 1 && <label className="block min-w-0 space-y-1.5 text-[13px] text-muted-foreground">
          <span>{L('项目根目录', 'Workspace root')}</span>
          <Menu className="flex w-full">
            <MenuTrigger render={<Button type="button" variant="outline" className="w-full max-w-full min-w-0 justify-start overflow-hidden" disabled={loading || saving}>
              <span className="min-w-0 flex-1 truncate text-left">{directory.home}</span>
            </Button>} />
            <MenuPopup align="start" className="w-full max-w-full">
              {directory.roots.map(root => <MenuItem key={root} onClick={() => navigate(root)}><span className="break-all">{root}</span></MenuItem>)}
            </MenuPopup>
          </Menu>
        </label>}
        <p className="m-0 rounded-xl bg-muted/75 px-3 py-2 font-mono text-[12px] leading-relaxed text-muted-foreground break-all">
          {directory?.path ?? L('读取执行电脑上的项目目录…','Loading folders on this computer…')}
        </p>
        <div className="flex flex-wrap gap-2">
          {directory?.parent && <Button type="button" variant="secondary" size="sm" disabled={loading||saving}
            onClick={()=>navigate(directory.parent!)}><ArrowLeft className="size-3.5"/>{L('上一级','Parent folder')}</Button>}
          {directory && directory.path!==directory.home && <Button type="button" variant="secondary" size="sm" disabled={saving||loading}
            onClick={()=>navigate(directory.home)}><Home className="size-3.5"/>{L('根目录','Root folder')}</Button>}
          {directory?.canCreateFolder && <Button type="button" variant="ghost" size="sm" disabled={saving||loading}
            onClick={()=>setCreating(value=>!value)}><Plus className="size-3.5"/>{L('新建文件夹','New folder')}</Button>}
          {hostKey==='local' && !__DW_NATIVE_SHELL__ && typeof window !== 'undefined' && Boolean((window as unknown as { duolaworkDesktop?: { isDesktop?: boolean } }).duolaworkDesktop?.isDesktop) && <Button type="button" variant="ghost" size="sm" disabled={saving||loading}
            onClick={()=>void chooseNativeFolder()}>{L('用系统窗口选择','Choose with system dialog')}</Button>}
        </div>
        {creating && <form className="flex gap-2" onSubmit={event=>{event.preventDefault();void createFolder();}}>
          <input className="h-11 min-w-0 flex-1 rounded-lg border border-border bg-background px-3" autoFocus
            aria-label={L('文件夹名称','Folder name')} value={folderName} onChange={event=>setFolderName(event.target.value)} disabled={saving||loading}/>
          <Button type="submit" disabled={saving||loading||!folderName.trim()}>{L('创建','Create')}</Button>
        </form>}
        {error && <div className="flex items-center gap-2 rounded-xl bg-destructive/8 px-3 py-2 text-[12.5px] text-destructive-foreground">
          <p role="alert" className="m-0 min-w-0 flex-1 break-words">{error}</p>
          <Button type="button" variant="ghost" size="xs" disabled={saving} onClick={()=>setRetry(value=>value+1)}>{L('重试','Retry')}</Button>
          <Button type="button" variant="ghost" size="xs" disabled={saving} onClick={()=>navigate('')}>{L('根目录','Root folder')}</Button>
        </div>}
        {loading ? <div className="flex items-center justify-center gap-2 py-8 text-[13px] text-muted-foreground" role="status">
          <Spinner className="size-4"/>{L('正在读取目录…','Loading folders…')}
        </div> : directory && <ul className="m-0 max-h-[35vh] list-none divide-y divide-border overflow-auto rounded-2xl border border-border bg-card p-0" aria-label={L('子目录','Subfolders')}>
          {directory.entries.map(entry=><li key={entry.path}>
            <button type="button" aria-label={entry.name} disabled={saving||entry.accessible===false} onClick={()=>navigate(entry.path)}
              title={entry.accessible===false?L('当前 Agent 无权访问','This Agent cannot access this folder'):undefined}
              className="flex min-h-11 w-full items-center gap-3 px-3.5 py-3 text-left text-[14px] hover:bg-accent disabled:opacity-40">
              <FolderOpen className="size-4 shrink-0 text-warning-foreground"/><span className="min-w-0 flex-1 truncate">{entry.name}</span>
              {entry.accessible===false?<span className="text-xs">{L('无权限','Unavailable')}</span>:<ChevronRight className="size-4 shrink-0 text-muted-foreground"/>}
            </button>
          </li>)}
          {!directory.entries.length&&<li className="px-4 py-8 text-center text-[13px] text-muted-foreground">{L('这里没有子目录','No subfolders here')}</li>}
        </ul>}
        {!workspace?.isMate && <label className="flex min-h-11 items-center gap-2 text-[13px] text-muted-foreground">
          <input type="checkbox" checked={alsoBindProject} onChange={event=>setAlsoBindProject(event.target.checked)} disabled={saving}/>
          {L('设为这个项目在当前电脑的默认目录','Use as the project default on this computer')}
        </label>}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={()=>void change('unbound')}>{L('使用独立空白空间','Use independent blank workspace')}</Button>
          {workspace?.isMate&&workspace.source!=='inherited_main'&&<Button type="button" variant="ghost" size="sm" disabled={saving}
            onClick={()=>void change('inherit')}>{L('恢复跟随主会话','Follow main conversation')}</Button>}
        </div>
      </div>
    </MobileSheet>
  );
}

export function WorkspaceHint({thread,onSaved}:{thread:ThreadRecord;onSaved:()=>void}) {
  const {L}=useI18n();
  const ws = thread.workspace;
  const hostLabel = ws?.targetHostLabel ?? L('当前电脑', 'this computer');
  const other = ws?.otherHostBindings?.[0];
  const otherFolder = other?.workspacePath.split(/[/\\]/).filter(Boolean).at(-1) || other?.workspacePath;
  const notice = ws?.compatibility === 'root_unavailable'
    ? L(`原目录在「${hostLabel}」不可用，当前在独立空间运行。`, `Previous folder on ${hostLabel} is unavailable; using an independent workspace.`)
    : other
      ? L(`当前在「${hostLabel}」独立空间运行，未关联目录（${other.hostLabel} 绑有 ${otherFolder}）。`, `Using an independent workspace on ${hostLabel} (${other.hostLabel}: ${otherFolder}).`)
      : L('当前使用独立空间，可关联这台电脑上的项目目录。','Using an independent workspace. Link a project on this computer when needed.');
  return <div role="status" className="mx-3 my-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
    <span>{notice}</span>
    <button type="button" className="text-info-foreground" onClick={()=>window.dispatchEvent(new CustomEvent('duolawork:choose-workspace',{detail:{threadId:thread.id}}))}>{L('选择目录','Choose folder')}</button>
    <button type="button" onClick={()=>{
      void fetch('/api/v2/threads/'+encodeURIComponent(thread.id)+'/workspace-directory',{
        method:'PUT',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({memberId:thread.activeOwnerMemberId,hostKey:thread.workspace?.targetHostKey,mode:'unbound'})
      }).then(response=>{if(response.ok)onSaved();});
    }}>{L('不再提示','Dismiss')}</button>
  </div>;
}

export function WorkspaceProjectRoots({projectId,members}:{projectId:string;members:MemberRecord[]}) {
  const {L}=useI18n();
  const [roots,setRoots]=useState<Array<{hostKey:string;path:string}>>([]);
  useEffect(()=>{
    const request=new AbortController();setRoots([]);
    void fetch('/api/v2/projects/'+encodeURIComponent(projectId)+'/workspace-roots',{signal:request.signal})
      .then(async response=>{if(response.ok)setRoots((await response.json()).roots);}).catch(()=>{});
    return()=>request.abort();
  },[projectId]);
  return <div className="space-y-1 text-xs text-muted-foreground">{roots.map(root=><p key={root.hostKey} className="break-all">
    {root.hostKey==='local'?L('本机','This computer'):members.find(member=>member.nodeId===root.hostKey)?.name??root.hostKey} · {root.path}
  </p>)}</div>;
}
