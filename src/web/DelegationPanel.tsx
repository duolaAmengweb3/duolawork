import {useCallback,useEffect,useState} from 'react';
import {GitFork,Plus,Square,CheckCircle2,LoaderCircle,ArrowLeft} from 'lucide-react';
import type {MemberRecord,ModelPreference,ThreadRecord} from '../shared/types.js';
import {useI18n} from './lib/i18n.js';
import {MobileSheet} from './lib/mobile-sheet.js';
import {Menu,MenuItem,MenuPopup,MenuTrigger} from './components/ui/menu.js';
import {ModelPicker} from './ModelPicker.js';
import {workMateRequest} from './WorkMatePanel.js';
type Task={taskId:string;childThreadId:string;title:string;role:string;memberId:string;model:ModelPreference|null;isolation:string;worktreePath:string|null;branchName:string|null;status:string;stopPending:boolean;summary:string|null;createdAt:string};
export default function DelegationPanel({thread,members,onOpen}:{thread:ThreadRecord;members:MemberRecord[];onOpen:(id:string)=>void}){
 const{L}=useI18n();const[open,setOpen]=useState(false);const[tasks,setTasks]=useState<Task[]>([]);const[limit,setLimit]=useState(3);const[allowed,setAllowed]=useState(false);const[parentId,setParentId]=useState<string|null>(null);const[available,setAvailable]=useState<string[]>([]);
 const[creating,setCreating]=useState(false);const[body,setBody]=useState('');const[memberId,setMemberId]=useState(thread.activeOwnerMemberId);const[preference,setPreference]=useState<ModelPreference|null>(null);
 const[isolate,setIsolate]=useState(Boolean(thread.workspacePath&&!thread.workspaceNodeId));const[busy,setBusy]=useState(false);const[error,setError]=useState('');
 const endpoint='/api/v2/threads/'+encodeURIComponent(thread.id)+'/delegations';
 const refresh=useCallback(async()=>{const result=await workMateRequest<{tasks:Task[];maxConcurrent:number;canDelegate:boolean;parentThreadId:string|null;members:{id:string}[]}>(endpoint);setTasks(result.tasks);setLimit(result.maxConcurrent);setAllowed(result.canDelegate);setParentId(result.parentThreadId);const ids=result.members.map(member=>member.id);setAvailable(ids);setMemberId(current=>ids.includes(current)?current:'');},[endpoint]);
 useEffect(()=>{void refresh().catch(()=>{});const listener=(event:Event)=>{if((event as CustomEvent).detail?.threadId===thread.id)void refresh().catch(()=>{});};
  const foreground=()=>{if(!document.hidden)void refresh().catch(()=>{});};window.addEventListener('dw-delegations-updated',listener);document.addEventListener('visibilitychange',foreground);
  return()=>{window.removeEventListener('dw-delegations-updated',listener);document.removeEventListener('visibilitychange',foreground);};
 },[refresh,thread.id]);
 const active=tasks.filter(task=>['working','waiting_for_children'].includes(task.status)||task.stopPending).length;
 useEffect(()=>{if(!active)return;const timer=setInterval(()=>{if(!document.hidden)void refresh().catch(()=>{});},4000);return()=>clearInterval(timer);},[active,refresh]);
 const stop=async(taskId?:string)=>{setBusy(true);setError('');try{await workMateRequest(endpoint+(taskId?'/'+encodeURIComponent(taskId):'/cancel-all'),taskId?'DELETE':'POST');await refresh();}catch(e){setError((e as Error).message);}finally{setBusy(false);}};
 const launch=async()=>{if(!body.trim())return;setBusy(true);setError('');try{const result=await workMateRequest<any>(endpoint,'POST',{task:body.trim(),memberId,isolation:isolate?'worktree':'shared',...(preference?{model:preference.model,effort:preference.effort}:{})});
  if(result.limited)throw Error(result.message);setCreating(false);setBody('');await refresh();
 }catch(e){setError((e as Error).message);}finally{setBusy(false);}};
 const ordered=[...tasks].sort((a,b)=>Number(['working','waiting_for_children'].includes(b.status)||b.stopPending)-Number(['working','waiting_for_children'].includes(a.status)||a.stopPending)||b.createdAt.localeCompare(a.createdAt));
 const selected=members.find(member=>member.id===memberId);
 const roleNames:Record<string,string>={implementation:L('开发','Implementation'),research:L('研究','Research'),review:L('审查','Review'),design:L('设计','Design'),test:L('测试','Test'),general:L('任务','Task')};
 if(parentId)return<button type="button" className="dw-btn dw-btn-ghost dw-btn-sm delegation-trigger" aria-label={L('返回主会话','Back to parent conversation')} onClick={()=>onOpen(parentId)}><ArrowLeft size={15}/><span>{L('主会话','Parent')}</span></button>;
 return<><button type="button" className="dw-btn dw-btn-ghost dw-btn-sm delegation-trigger" aria-label={L('子任务','Subtasks')} aria-expanded={open} onClick={()=>setOpen(true)}>
  <GitFork size={15}/><span>{L('子任务','Subtasks')}</span>{active>0&&<b>{active}</b>}
 </button><MobileSheet open={open} onOpenChange={setOpen} title={L('子任务','Subtasks')} closeLabel={L('关闭子任务面板','Close subtasks')} className="delegations-sheet">
  <div className="delegations-summary"><span>{L('进行中','Active')} <strong>{active} / {limit}</strong></span>
   {active>0&&<button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={()=>void stop()}><Square size={12}/>{L('全部停止','Stop all')}</button>}
   {allowed&&<button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy||active>=limit} onClick={()=>setCreating(value=>!value)}><Plus size={13}/>{L('新建子任务','New subtask')}</button>}
  </div>
  {tasks.length>0&&<div className="delegations-progress" role="progressbar" aria-label={L('子任务进度','Subtask progress')} aria-valuemin={0} aria-valuemax={tasks.length} aria-valuenow={tasks.length-active}><i style={{width:((tasks.length-active)/tasks.length*100)+'%'}}/></div>}
  {error&&<p role="alert" className="workbench-tool-error">{error}</p>}
  {creating&&<form className="delegation-form" onSubmit={event=>{event.preventDefault();void launch();}}>
   <label>{L('要完成什么','What should be done')}<textarea className="dw-textarea" autoFocus required maxLength={8000} value={body} onChange={event=>setBody(event.target.value)} placeholder={L('例如：检查这次改动，指出需要修复的问题','For example: review the changes and list issues to fix')}/></label>
   <div className="delegation-form-controls"><Menu><MenuTrigger render={<button type="button" className="dw-btn dw-btn-outline dw-btn-sm">{selected?.name??L('选择成员','Choose agent')}</button>}/><MenuPopup align="start">{members.filter(member=>available.includes(member.id)).map(member=><MenuItem key={member.id} onClick={()=>{setMemberId(member.id);setPreference(null);}}>{member.name}</MenuItem>)}</MenuPopup></Menu>
    {selected&&['codex-app-server','acp-stdio','claude-cli','remote-node'].includes(selected.driverKind)&&<ModelPicker key={memberId} threadId={thread.id} memberId={memberId} perModel onSelect={setPreference}/>}
   </div>
   {thread.workspacePath&&!thread.workspaceNodeId&&<label className="delegation-isolation"><input type="checkbox" checked={isolate} onChange={event=>setIsolate(event.target.checked)}/>{L('使用独立 Git 工作区，避免同时修改同一份文件','Use an isolated Git worktree to avoid concurrent file edits')}</label>}
   <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy||!body.trim()||!memberId}>{busy?L('正在启动…','Starting…'):L('开始执行','Start task')}</button>
  </form>}
  {!tasks.length&&!creating?<div className="development-empty"><GitFork size={26}/><strong>{allowed?L('把一部分工作交给另一个 Agent','Hand part of the work to another agent'):L('此工作区暂无可用的子任务成员','No subtask agent is available for this workspace')}</strong><p>{allowed?L('结果会自动回到当前对话。你可以随时查看进度或停止。','Results return to this conversation. Check progress or stop tasks at any time.'):L('请在设置中连接工作区所在电脑上的成员。','Connect an agent on the computer that hosts this workspace in Settings.')}</p></div>:
   <ol className="delegation-list">{ordered.map(task=>{const running=['working','waiting_for_children'].includes(task.status);return<li key={task.taskId}>
    <div className="delegation-row-title">{running?<LoaderCircle size={15} className="delegation-spinner"/>:<CheckCircle2 size={15}/>}<strong>{task.title}</strong><small>{task.stopPending?L('正在停止','Stopping'):task.status==='completed'?L('已完成','Completed'):task.status==='failed'?L('未完成','Failed'):task.status==='canceled'?L('已停止','Stopped'):L('进行中','Working')}</small></div>
    <p>{members.find(member=>member.id===task.memberId)?.name??task.memberId} · {roleNames[task.role]??task.role}{task.model?' · '+task.model.model:''}</p>
    {task.worktreePath&&<p className="delegation-worktree" title={task.worktreePath}>{task.branchName} · {task.worktreePath}</p>}
    {task.summary&&<p className="delegation-result">{task.summary.slice(0,240)}</p>}
    <div className="delegation-row-actions"><button type="button" className="dw-btn dw-btn-outline dw-btn-sm" onClick={()=>{setOpen(false);onOpen(task.childThreadId);}}>{L('打开会话','Open conversation')}</button>
     {running&&<button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={busy||task.stopPending} onClick={()=>void stop(task.taskId)}>{L('停止','Stop')}</button>}</div>
   </li>;})}</ol>}
 </MobileSheet></>;
}
