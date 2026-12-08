import {useEffect,useState,lazy,Suspense} from 'react';
const WorkspaceProjectRoots=lazy(()=>import('./WorkspaceDirectoryDialog.js').then(module=>({default:module.WorkspaceProjectRoots})));
import type {MemberRecord,ProjectRecord,ProjectScriptConfig} from '../shared/types.js';
import {useI18n} from './lib/i18n.js';import {workMateRequest} from './WorkMatePanel.js';
import {Menu,MenuTrigger,MenuPopup,MenuItem} from './components/ui/menu.js';
export default function ProjectSettings(){
 const{L}=useI18n();const[projects,setProjects]=useState<ProjectRecord[]>([]);const[members,setMembers]=useState<MemberRecord[]>([]);const[selected,setSelected]=useState('');const[edit,setEdit]=useState<ProjectRecord|null>(null);const[error,setError]=useState('');const[busy,setBusy]=useState(false);
 useEffect(()=>{void workMateRequest<{projects:ProjectRecord[];members:MemberRecord[]}>('/api/v2/bootstrap').then(result=>{setProjects(result.projects.filter(p=>p.id!=='default'));setMembers(result.members);}).catch(e=>setError(e.message));},[]);
 const save=async()=>{if(!edit)return;setBusy(true);setError('');try{const result=await workMateRequest<{project:ProjectRecord}>('/api/v2/projects/'+encodeURIComponent(edit.id),'PATCH',edit);setProjects(current=>current.map(p=>p.id===edit.id?result.project:p));setEdit(result.project);window.dispatchEvent(new Event('dw-projects-refresh'));}catch(e){setError((e as Error).message);}finally{setBusy(false);}};
 const script=(id:string,patch:Partial<ProjectScriptConfig>)=>setEdit(current=>current&&({...current,scripts:current.scripts.map(s=>s.id===id?{...s,...patch}:s)}));
 return<section className="project-settings"><h2>{L('项目设置','Project settings')}</h2>
  <Menu><MenuTrigger render={<button className="dw-btn dw-btn-outline">{projects.find(p=>p.id===selected)?.title||L('选择项目','Choose a project')}</button>}/><MenuPopup>{projects.map(p=><MenuItem key={p.id} onClick={()=>{setSelected(p.id);setEdit(p);setError('');}}>{p.title}</MenuItem>)}</MenuPopup></Menu>
  {edit&&<form onSubmit={event=>{event.preventDefault();void save();}} className="project-settings-form"><p className="break-all text-muted-foreground text-xs">{edit.workspaceRoot}</p>
   <Suspense fallback={null}><WorkspaceProjectRoots projectId={edit.id} members={members}/></Suspense>
   <label>{L('项目名称','Project name')}<input className="dw-input" value={edit.title} required onChange={event=>setEdit({...edit,title:event.target.value})}/></label>
   <label><input type="checkbox" checked={edit.defaultEnvMode==='worktree'} onChange={event=>setEdit({...edit,defaultEnvMode:event.target.checked?'worktree':'local'})}/>{L('新对话默认使用独立工作树','Use an isolated worktree for new conversations')}</label>
   <label><input type="checkbox" checked={edit.startFromOrigin} onChange={event=>setEdit({...edit,startFromOrigin:event.target.checked})}/>{L('工作树从远端最新分支开始','Start worktrees from the latest remote branch')}</label>
   <label><input type="checkbox" checked={edit.autoPull} onChange={event=>setEdit({...edit,autoPull:event.target.checked})}/>{L('在原目录新建对话前拉取远端改动','Pull remote changes before starting in the project folder')}</label>
   <div className="settings-row"><span>{L('默认成员','Default agent')}</span><Menu><MenuTrigger render={<button type="button" className="dw-btn dw-btn-outline">{members.find(m=>m.id===edit.defaultMemberId)?.name||L('跟随当前选择','Use current selection')}</button>}/><MenuPopup><MenuItem onClick={()=>setEdit({...edit,defaultMemberId:null})}>{L('跟随当前选择','Use current selection')}</MenuItem>{members.map(m=><MenuItem key={m.id} onClick={()=>setEdit({...edit,defaultMemberId:m.id})}>{m.name}</MenuItem>)}</MenuPopup></Menu></div>
   <label>{L('默认模型（可留空）','Default model (optional)')}<input className="dw-input" value={edit.defaultModel?.model??''} onChange={event=>setEdit({...edit,defaultModel:event.target.value.trim()?{model:event.target.value.trim(),effort:edit.defaultModel?.effort}:null})}/></label>
   <h3>{L('开发脚本','Development scripts')}</h3>
   {edit.scripts.map(item=><fieldset key={item.id}><input className="dw-input" aria-label={L('脚本名称','Script name')} value={item.name} placeholder={L('名称','Name')} required onChange={event=>script(item.id,{name:event.target.value})}/>
    <textarea className="dw-textarea" aria-label={L('脚本命令','Script command')} value={item.command} placeholder="npm run dev" required onChange={event=>script(item.id,{command:event.target.value})}/>
    <div>{(['runOnWorktreeCreate','runOnSettle','stopOnSettle'] as const).map((field,index)=><label key={field}><input type="checkbox" checked={Boolean(item[field])} onChange={event=>script(item.id,{[field]:event.target.checked})}/>{[L('创建工作树时运行','Run on worktree creation'),L('PR 结束时运行','Run when PR settles'),L('PR 结束时停止','Stop when PR settles')][index]}</label>)}</div>
    <button className="dw-btn dw-btn-ghost dw-btn-sm" type="button" onClick={()=>setEdit({...edit,scripts:edit.scripts.filter(s=>s.id!==item.id)})}>{L('移除脚本','Remove script')}</button></fieldset>)}
   <button className="dw-btn dw-btn-outline dw-btn-sm" type="button" onClick={()=>setEdit({...edit,scripts:[...edit.scripts,{id:crypto.randomUUID(),name:'',command:''}]})}>{L('添加脚本','Add script')}</button>
   <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy}>{busy?L('正在保存…','Saving…'):L('保存项目设置','Save project settings')}</button>
  </form>}{error&&<p role="alert" className="workbench-tool-error">{error}</p>}
 </section>;
}
