import {useEffect,useState} from 'react';
import {ExternalLink,ArrowLeft,RefreshCw} from 'lucide-react';
import type {PullRequestTarget} from './ThreadProjectBar.js';
import {useI18n} from './lib/i18n.js';
import {MarkdownView} from './markdown.js';
import {workMateRequest} from './WorkMatePanel.js';
import {Menu,MenuTrigger,MenuPopup,MenuItem} from './components/ui/menu.js';

type Pull={number:number;repository?:string;title?:string;url:string;state:string;headRefOid:string;headRefName:string;baseRefName:string;body?:string;
 statusCheckRollup?:any[];threads?:any[];comments?:any[];checksPassed:number;checksFailed:number;checksPending:number;unresolved:number;diff?:string};
export default function PullRequestPane({threadId,target,onBack}:{threadId:string;target?:PullRequestTarget|null;onBack:()=>void}){
 const{L}=useI18n();const[items,setItems]=useState<any[]>([]);const[linked,setLinked]=useState<any[]>([]);const[issues,setIssues]=useState<any[]>([]);
 const[repository,setRepository]=useState(target?.repository??'');const[number,setNumber]=useState(target?.number??0);const[pr,setPr]=useState<Pull|null>(null);
 const[busy,setBusy]=useState(false);const[error,setError]=useState('');const[logs,setLogs]=useState('');const[confirm,setConfirm]=useState(false);
 const[mergeMethod,setMergeMethod]=useState('squash');const[auto,setAuto]=useState(false);const[comment,setComment]=useState('');const[title,setTitle]=useState('');const[body,setBody]=useState('');const[create,setCreate]=useState(false);
 const[issueMode,setIssueMode]=useState(false);const[issue,setIssue]=useState<any>(null);
 const tool=(name:string,args:Record<string,unknown>={})=>workMateRequest<any>('/api/v2/threads/'+encodeURIComponent(threadId)+'/development','POST',{tool:name,arguments:{...(repository?{repository}:{}),...args}});
 const action=async(fn:()=>Promise<unknown>)=>{setBusy(true);setError('');try{await fn();}catch(error){setError((error as Error).message);}finally{setBusy(false);}};
 const list=async()=>{const result=await tool('pull_request_list',{state:'open'});setItems(result.pullRequests);const links=await tool('list_thread_pull_requests');setLinked(links.pullRequests);};
 const read=async(n=number,repo=repository)=>{const result=await tool('pull_request_read',{number:n,...(repo?{repository:repo}:{})});setPr(result);setNumber(n);setLogs('');setConfirm(false);};
 useEffect(()=>{setPr(null);setNumber(target?.number??0);setRepository(target?.repository??'');setIssueMode(false);setIssue(null);void action(()=>target?.number?read(target.number,target.repository):list());},[threadId,target?.nonce]);
 return<section className="workbench-tool pr-pane" aria-label={L('拉取请求','Pull requests')}>
  <div className="workbench-tool-line"><button className="preview-icon" onClick={onBack}><ArrowLeft size={13}/>{L('改动','Changes')}</button><strong>{issueMode?'Issues':'Pull requests'}</strong>
   <button className="preview-icon ml-auto" disabled={busy} aria-label={L('刷新 PR','Refresh PR')} onClick={()=>void action(()=>issueMode?tool('list_issues').then(r=>setIssues(r.issues)):pr?read():list())}><RefreshCw size={13}/></button></div>
  {error&&<p role="alert" className="workbench-tool-error">{error}</p>}
  {!pr&&!issue&&<><div className="workbench-tool-line"><button className="dw-btn dw-btn-outline dw-btn-sm" aria-pressed={!issueMode} onClick={()=>{setIssueMode(false);void action(list);}}>PR</button>
   <button className="dw-btn dw-btn-outline dw-btn-sm" aria-pressed={issueMode} onClick={()=>{setIssueMode(true);void action(async()=>setIssues((await tool('list_issues')).issues));}}>Issues</button>
   <button className="dw-btn dw-btn-primary dw-btn-sm ml-auto" onClick={()=>{setCreate(!create);setTitle('');setBody('');}}>{L('新建','New')}</button></div>
   <form className="workbench-tool-line" onSubmit={event=>{event.preventDefault();void action(async()=>{if(issueMode){setIssue(await tool('read_issue',{number}));}else{await tool('link_pull_request',{number});await read();}});}}>
    <input className="dw-input min-w-0 flex-1" value={repository} placeholder="owner/repository" aria-label={L('GitHub 仓库','GitHub repository')} onChange={event=>setRepository(event.target.value)}/>
    <input className="dw-input pr-number" type="number" min="1" value={number||''} aria-label={L('编号','Number')} placeholder="#" onChange={event=>setNumber(Number(event.target.value))}/>
    <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy||!number}>{issueMode?L('打开','Open'):L('关联','Link')}</button></form>
   {create&&<form className="pr-create" onSubmit={event=>{event.preventDefault();void action(async()=>{const result=await tool(issueMode?'create_issue':'pull_request_create',{title,body});setCreate(false);if(issueMode){setIssue(await tool('read_issue',{number:result.number}));}else await read(result.number);});}}>
    <input className="dw-input" aria-label={L('标题','Title')} placeholder={L('标题','Title')} value={title} onChange={event=>setTitle(event.target.value)} required/>
    <textarea className="dw-textarea" aria-label={L('正文','Body')} placeholder={L('说明本次改动','Describe the change')} value={body} onChange={event=>setBody(event.target.value)}/>
    <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy||!title.trim()}>{issueMode?L('创建 Issue','Create issue'):L('推送并创建 PR','Push and create PR')}</button></form>}
   {(issueMode?issues:items).map(item=><button type="button" className="pr-list-row" key={item.number} disabled={busy} onClick={()=>void action(async()=>{if(issueMode)setIssue(await tool('read_issue',{number:item.number}));else await read(item.number);})}>
    <span>#{item.number} {item.title}</span><small>{item.state}{!issueMode&&linked.some(link=>link.number===item.number)?' · '+L('已关联','Linked'):''}</small></button>)}
   {!busy&&!(issueMode?issues:items).length&&<p>{L('没有打开的项目','No open items')}</p>}
  </>}
  {pr&&<><button className="preview-icon" onClick={()=>{setPr(null);void action(list);}}>‹ {L('全部 PR','All PRs')}</button>
   <h3>#{pr.number} {pr.title}</h3><div className="workbench-tool-line flex-wrap"><span>{pr.state} · {pr.headRefName} → {pr.baseRefName}</span><a href={pr.url} target="_blank" rel="noreferrer" className="preview-icon" aria-label={L('在 GitHub 打开','Open in GitHub')}><ExternalLink size={13}/></a></div>
   <div className="pr-summary"><span>✓ {pr.checksPassed}</span><span>× {pr.checksFailed}</span><span>◷ {pr.checksPending}</span><span>{pr.unresolved} {L('未解决评审','unresolved reviews')}</span></div>
   <MarkdownView text={pr.body??''}/>
   <div className="workbench-tool-line flex-wrap"><button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={()=>void action(async()=>{await tool('link_pull_request',{number});await list();})}>{L('关联到对话','Link to thread')}</button>
    <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={()=>void action(()=>tool('watch_pull_request',{number,until:'checks'}))}>{L('检查完成后通知','Notify when checks finish')}</button>
    <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={()=>void action(()=>tool('watch_pull_request',{number,until:'merged'}))}>{L('合并后通知','Notify when merged')}</button>
    <button className="dw-btn dw-btn-ghost dw-btn-sm" disabled={busy} onClick={()=>void action(()=>tool('unwatch_pull_request',{number}))}>{L('停止关注','Stop watching')}</button></div>
   <h4>{L('检查','Checks')}</h4>{pr.statusCheckRollup?.map((check,index)=>{const runId=Number(/\/actions\/runs\/(\d+)/.exec(check.detailsUrl??check.targetUrl??'')?.[1]);return<div className="pr-check" key={index}><span>{check.name??check.context} · {check.conclusion??check.status??check.state}</span>
    {runId>0&&<><button className="preview-icon" disabled={busy} onClick={()=>void action(async()=>setLogs((await tool('ci_logs',{runId,all:true})).logs))}>{L('日志','Logs')}</button><button className="preview-icon" disabled={busy} onClick={()=>void action(()=>tool('ci_rerun',{runId}))}>{L('重跑失败项','Rerun failed')}</button></>}</div>;})}
   {logs&&<pre className="workbench-diff">{logs}</pre>}
   <h4>{L('评审与评论','Reviews and comments')}</h4>
   {pr.threads?.map(thread=><article className="pr-review" key={thread.id}><small>{thread.path}:{thread.line} · {thread.isResolved?L('已解决','Resolved'):L('待解决','Unresolved')}</small>
    {thread.comments?.nodes?.map((entry:any)=><div key={entry.id}><strong>{entry.author?.login}</strong><MarkdownView text={entry.body}/></div>)}
    <form onSubmit={event=>{event.preventDefault();const form=event.currentTarget;const reply=new FormData(form).get('reply');void action(async()=>{await tool('pull_request_respond',{number,threadId:thread.id,body:reply});form.reset();await read();});}}>
     <input className="dw-input" name="reply" aria-label={L('回复评审','Reply to review')} required/><button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy}>{L('回复','Reply')}</button>
     <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" disabled={busy} onClick={()=>void action(async()=>{await tool('pull_request_respond',{number,threadId:thread.id,action:thread.isResolved?'reopen':'resolve'});await read();})}>{thread.isResolved?L('重新打开','Reopen'):L('标记已解决','Resolve')}</button></form></article>)}
   {pr.comments?.map((entry:any)=><article className="pr-review" key={entry.id}><strong>{entry.author?.login}</strong><MarkdownView text={entry.body}/></article>)}
   <form className="pr-create" onSubmit={event=>{event.preventDefault();void action(async()=>{await tool('pull_request_respond',{number,body:comment});setComment('');await read();});}}>
    <textarea className="dw-textarea" value={comment} aria-label={L('PR 评论','PR comment')} placeholder={L('添加评论','Add a comment')} onChange={event=>setComment(event.target.value)}/>
    <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy||!comment.trim()}>{L('发送评论','Post comment')}</button>
    <button type="button" className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy||!comment.trim()} onClick={()=>void action(()=>tool('pull_request_review',{number,body:comment,event:'COMMENT',expectedHeadSha:pr.headRefOid}))}>{L('提交评审','Submit review')}</button></form>
   {pr.state==='OPEN'&&<div className="pr-merge"><button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy} onClick={()=>setConfirm(!confirm)}>{L('合并 PR…','Merge PR…')}</button>
    {confirm&&<div role="alertdialog" aria-label={L('确认合并 PR','Confirm PR merge')}><p>{L('即将合并以下提交，请确认已查看检查与评审。','Review checks and feedback before merging this commit.')}</p><code>{pr.headRefOid.slice(0,12)}</code>
     <Menu><MenuTrigger render={<button className="dw-btn dw-btn-outline dw-btn-sm">{mergeMethod}</button>}/><MenuPopup>{['squash','merge','rebase'].map(method=><MenuItem key={method} onClick={()=>setMergeMethod(method)}>{method}</MenuItem>)}</MenuPopup></Menu>
     <label><input type="checkbox" checked={auto} onChange={event=>setAuto(event.target.checked)}/>{L('检查通过后自动合并','Auto merge after checks pass')}</label>
     <button className="dw-btn dw-btn-primary dw-btn-sm" disabled={busy} onClick={()=>void action(async()=>{await tool('pull_request_merge',{number,method:mergeMethod,auto,expectedHeadSha:pr.headRefOid});await read();})}>{L('确认合并','Confirm merge')}</button></div>}</div>}
  </>}
  {issue&&<><button className="preview-icon" onClick={()=>setIssue(null)}>‹ Issues</button><h3>#{issue.number} {issue.title}</h3><MarkdownView text={issue.body??''}/>
   <div className="workbench-tool-line"><button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={()=>void action(()=>tool('link_issue',{number:issue.number}))}>{L('关联到对话','Link to thread')}</button>
    <button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy} onClick={()=>void action(async()=>{await tool('set_issue_state',{number:issue.number,state:issue.state==='OPEN'?'closed':'open'});setIssue(await tool('read_issue',{number:issue.number}));})}>{issue.state==='OPEN'?L('关闭 Issue','Close issue'):L('重新打开','Reopen')}</button></div>
   {issue.comments?.map((entry:any)=><article className="pr-review" key={entry.id}><strong>{entry.author?.login}</strong><MarkdownView text={entry.body}/></article>)}
   <form className="pr-create" onSubmit={event=>{event.preventDefault();void action(async()=>{await tool('comment_on_issue',{number:issue.number,body:comment});setComment('');setIssue(await tool('read_issue',{number:issue.number}));});}}>
    <textarea className="dw-textarea" aria-label={L('Issue 评论','Issue comment')} value={comment} onChange={event=>setComment(event.target.value)}/><button className="dw-btn dw-btn-outline dw-btn-sm" disabled={busy||!comment.trim()}>{L('发送评论','Post comment')}</button></form>
  </>}
  {busy&&<p role="status">{L('正在读取 GitHub…','Working with GitHub…')}</p>}
 </section>;
}
