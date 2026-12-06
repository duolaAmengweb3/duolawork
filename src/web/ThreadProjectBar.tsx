import {useEffect,useState} from 'react';
import {GitBranch,GitPullRequest,ChevronDown,Plus} from 'lucide-react';
import type {ProjectRecord,ThreadRecord} from '../shared/types.js';
import {Menu,MenuItem,MenuPopup,MenuTrigger} from './components/ui/menu.js';
import {MobileSheet} from './lib/mobile-sheet.js';
import {useI18n} from './lib/i18n.js';
import {useViewData} from './view-cache.js';
import {workMateRequest} from './WorkMatePanel.js';
export type PullRequestTarget={threadId:string;repository:string;number:number;nonce:number};
type Worktree={path:string;branch:string|null;head:string};
type Pull={repository:string;number:number;state:string;checksPassed:number;checksFailed:number;checksPending:number;unresolved:number};
export default function ThreadProjectBar({thread,project,running,onThread,onPullRequest}:{thread:ThreadRecord;project?:ProjectRecord;running:boolean;onThread:(thread:ThreadRecord)=>void;onPullRequest:(target:PullRequestTarget)=>void}){
 const{L}=useI18n();const base='/api/v2/threads/'+encodeURIComponent(thread.id);
 const{data:workspace,read}=useViewData<{isRepo:boolean;worktrees:Worktree[];current?:Worktree}>(base+'/worktree-status',0,true);
 const{data:pulls,read:readPulls}=useViewData<{pullRequests:Pull[]}>(base+'/pull-requests',0,true);
 const[creating,setCreating]=useState(false);const[branch,setBranch]=useState('');const[baseRef,setBaseRef]=useState('');const[fromOrigin,setFromOrigin]=useState(project?.startFromOrigin??true);
 const[busy,setBusy]=useState(false);const[error,setError]=useState('');
 useEffect(()=>{void read().catch(()=>{});void readPulls().catch(()=>{});},[read,readPulls]);
 useEffect(()=>{const refresh=(event:Event)=>{if((event as CustomEvent).detail?.threadId!==thread.id)return;void read(true).catch(()=>{});void readPulls(true).catch(()=>{});};
  window.addEventListener('dw-project-state',refresh);return()=>window.removeEventListener('dw-project-state',refresh);
 },[thread.id,read,readPulls]);
 if(!workspace?.isRepo)return null;
 const current=workspace.current??workspace.worktrees.find(item=>item.path===thread.workspacePath);
 return<div className="thread-project-bar">
  <Menu><MenuTrigger render={<button type="button" className="project-branch" aria-label={L('项目分支','Project branch')} title={thread.workspacePath??''}>
   <GitBranch size={12}/><span>{current?.branch||thread.branchName||'HEAD'}</span><ChevronDown size={11}/></button>}/>
   <MenuPopup align="start"><MenuItem disabled={running} onClick={()=>{setBranch('');setError('');setCreating(true);}}><Plus size={13}/>{L('新建独立工作树','New isolated worktree')}</MenuItem>
    {workspace.worktrees.filter(item=>item.path!==thread.workspacePath).map(item=><MenuItem key={item.path} disabled={running||busy} onClick={async()=>{
     setBusy(true);try{const result=await workMateRequest<{thread:ThreadRecord}>(base+'/worktree-select','POST',{path:item.path});onThread(result.thread);}
     catch(error){setError((error as Error).message);}finally{setBusy(false);}
    }}>{item.branch||item.head.slice(0,8)}</MenuItem>)}
   </MenuPopup>
  </Menu>
  {pulls?.pullRequests.map(pull=><button type="button" className="project-pr-pill" key={pull.repository+pull.number} data-state={pull.state}
   title={`${pull.repository} · ${L('通过','Passed')} ${pull.checksPassed} · ${L('失败','Failed')} ${pull.checksFailed} · ${L('未解决评审','Unresolved reviews')} ${pull.unresolved}`}
   onClick={()=>onPullRequest({threadId:thread.id,repository:pull.repository,number:pull.number,nonce:Date.now()})}>
   <GitPullRequest size={12}/><span>#{pull.number}</span>{pull.checksFailed>0?<span className="text-destructive">{pull.checksFailed} ×</span>:pull.checksPassed>0?<span className="text-success-foreground">{pull.checksPassed} ✓</span>:null}
   {pull.unresolved>0&&<span>{pull.unresolved} {L('待处理','to resolve')}</span>}
  </button>)}
  {error&&!creating&&<span role="alert" className="workbench-tool-error">{error}</span>}
  <MobileSheet open={creating} onOpenChange={open=>{if(!busy)setCreating(open);}} title={L('新建独立工作树','New isolated worktree')} dismissible={!busy} className="project-worktree-dialog">
   <form onSubmit={async event=>{event.preventDefault();setBusy(true);setError('');try{
    const result=await workMateRequest<{thread:ThreadRecord}>(base+'/worktree-handoff','POST',{branch,baseRef:baseRef||undefined,startFromOrigin:fromOrigin});
    onThread(result.thread);setCreating(false);
   }catch(error){setError((error as Error).message);}finally{setBusy(false);}}}>
    <label>{L('分支名称','Branch name')}<input className="dw-input" value={branch} required autoFocus placeholder="feature/my-change" onChange={event=>setBranch(event.target.value)}/></label>
    <label>{L('起始分支或提交','Base branch or commit')}<input className="dw-input" value={baseRef} placeholder={L('当前提交','Current commit')} onChange={event=>setBaseRef(event.target.value)}/></label>
    <label className="project-option"><input type="checkbox" checked={fromOrigin} onChange={event=>setFromOrigin(event.target.checked)}/>{L('从远端最新分支开始','Start from the latest remote branch')}</label>
    <p>{L('未提交的改动会留在当前目录。已有文件不会被移动。','Uncommitted changes stay in the current folder. Existing files are retained.')}</p>
    {error&&<p role="alert" className="workbench-tool-error">{error}</p>}
    <button className="dw-btn dw-btn-primary" disabled={busy||!branch.trim()}>{busy?L('正在创建…','Creating…'):L('创建并切换','Create and switch')}</button>
   </form>
  </MobileSheet>
 </div>;
}
