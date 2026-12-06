import { createHash } from 'node:crypto';
import type { PermissionMode } from '../shared/types.js';
import type { DynamicToolDefinition, TurnDispatchInput } from './drivers/types.js';
import { redactSecrets } from './drivers/types.js';
import type { DuolaWorkDatabase } from './db.js';
import type { ThreadEngine } from './threads.js';
import type { ThreadSearch } from './thread-search.js';
import type { Delegations } from './delegations.js';

const str={type:'string'}, integer={type:'integer'};
const definitions: [string,string,Record<string,unknown>,string[]?][] = [
 ['orchestrator_capabilities','查看可用成员、并发上限和单层子任务限制。',{}],
 ['delegate_task','启动独立子任务，默认异步返回。完成后结果自动返回此对话。',{task:str,title:str,memberId:str,role:{type:'string',enum:['implementation','research','review','design','test','general']},
   model:str,effort:str,isolation:{type:'string',enum:['shared','worktree']},permissionMode:{type:'string',enum:['full_access','auto_accept_edits','approval_required','read_only']},
   mode:{type:'string',enum:['async','wait']},timeoutMs:integer,outputSchema:{type:'object'},clientRequestId:str},['task']],
 ['task_status','查看此对话派发的子任务进度与结构化结果。',{taskId:str}],
 ['task_cancel','请求停止一个子任务。不会停止其他对话。',{taskId:str},['taskId']],
 ['submit_output','提交当前子任务约定的结构化结果，验证不通过时按 errors 修正。',{output:{}},['output']],
 ['thread_list','列出当前项目或指定项目的对话。',{projectId:str,limit:integer}],
 ['thread_search','跨会话与只读历史全文检索。支持中文和英文关键词。',{query:str,projectId:str,limit:integer},['query']],
 ['thread_read','按消息序号读取对话或只读归档，返回阅读游标。',{threadId:str,fromSeq:integer,limit:integer,maxChars:integer,textOffset:integer},['threadId']],
 ['thread_launch','启动一个新会话执行任务。使用与子任务相同的并发、深度和权限限制。',{body:str,title:str,memberId:str,model:str,effort:str,isolation:{type:'string',enum:['shared','worktree']},clientRequestId:str},['body']],
 ['thread_send','将消息加入指定会话的待发队列。',{threadId:str,body:str,clientRequestId:str},['threadId','body']],
 ['thread_transfer','分叉历史，或将当前会话的结果汇总回目标会话。merge_back 转移上下文，代码合并需另行审查。',
   {action:{type:'string',enum:['fork','merge_back']},threadId:str,messageId:str,title:str,summary:str,clientRequestId:str},['action']]
];
export const THREAD_READ_NAMES=new Set(['orchestrator_capabilities','task_status','thread_list','thread_search','thread_read','submit_output']);
export const THREAD_ORCHESTRATION_NAMES=new Set(definitions.map(([name])=>name));
export const THREAD_ORCHESTRATION_TOOLS:DynamicToolDefinition[]=definitions.map(([name,description,properties,required])=>({name,description,
 inputSchema:{type:'object',properties,required:required??[],additionalProperties:false}}));

export class ThreadTools {
 constructor(private readonly db:DuolaWorkDatabase,private readonly threads:ThreadEngine,private readonly search:ThreadSearch,private readonly delegations:Delegations){}
 tools(threadId:string,readOnly=false){return THREAD_ORCHESTRATION_TOOLS.filter(tool=>(!readOnly||THREAD_READ_NAMES.has(tool.name))&&
   (!this.delegations.isChild(threadId)||!['delegate_task','thread_launch'].includes(tool.name))&&
   (tool.name!=='submit_output'||this.delegations.isChild(threadId)));}
 async tool(threadId:string,name:string,args:Record<string,unknown>,mode:PermissionMode,attemptId?:string,approve?:TurnDispatchInput['onApproval'],alive=()=>true):Promise<unknown>{
  if(!this.tools(threadId,mode==='read_only').some(tool=>tool.name===name)||!alive())throw new Error('当前回合没有此会话工具权限');
  if(!THREAD_READ_NAMES.has(name)&&mode!=='full_access'){
   const choice=await approve?.({kind:'permission',title:'确认会话操作',summary:THREAD_ORCHESTRATION_TOOLS.find(tool=>tool.name===name)!.description,
    detail:redactSecrets(JSON.stringify(args),4000),options:[{id:'deny',label:'取消',allow:false},{id:'allow',label:'允许这一次',allow:true}]});
   if(choice!=='allow'||!alive())throw new Error('会话操作未获批准');
  }
  if(name==='orchestrator_capabilities'){const result=this.delegations.capabilities(threadId);return {...result,canDelegate:result.canDelegate&&mode!=='read_only'};}
  if(name==='delegate_task'||name==='thread_launch')return this.delegations.delegate(threadId,name==='thread_launch'?{...args,task:args.body}:args,attemptId);
  if(name==='task_status')return args.taskId?this.delegations.status(threadId,args.taskId):{tasks:this.delegations.list(threadId)};
  if(name==='task_cancel')return this.delegations.cancel(threadId,args.taskId);
  if(name==='submit_output')return this.delegations.submit(threadId,args.output);
  if(name==='thread_list'){
   const project=typeof args.projectId==='string'?args.projectId:this.threads.getThread(threadId)?.projectId;
   return {threads:this.threads.listThreads().filter(thread=>!project||thread.projectId===project).slice(0,Math.max(1,Math.min(100,Number(args.limit)||30)))};
  }
  if(name==='thread_search')return this.search.search(args);
  if(name==='thread_read'){
   const id=String(args.threadId);const archive=this.search.archive(id);const from=Math.max(1,Number(args.fromSeq)||1);const limit=Math.max(1,Math.min(100,Number(args.limit)||20));
   if(archive){const rows=archive.messages.filter(row=>Number(row.seq)>=from).slice(0,limit);return {archive:archive.archive,readOnly:true,...this.bounded(rows.map(row=>({id:row.id,seq:row.seq,body:row.body,author:row.authorName})),args.maxChars,args.textOffset)};}
   const target=this.threads.getThread(id);if(!target)throw new Error('对话或归档不存在');
   const messages=this.threads.listMessages(id,{fromSeq:from,toSeq:from+limit-1}).map(message=>({id:message.id,seq:message.seq,body:message.body,author:message.authorKind,turnStatus:message.turnStatus}));
   return {thread:target,...this.bounded(messages,args.maxChars,args.textOffset)};
  }
  if(name==='thread_send'){
   const target=String(args.threadId);if(target===threadId)throw new Error('请向其他会话发送，当前会话直接回复即可');
   if(this.delegations.isChild(threadId)&&!this.db.sqlite.prepare('SELECT 1 FROM v2_delegations WHERE child_thread_id=? AND parent_thread_id=?').get(threadId,target))throw new Error('子任务只能向父对话回报');
   return this.delegations.send(threadId,target,args.body,args.clientRequestId);
  }
  if(name==='thread_transfer'&&args.action==='fork'){
   if(this.delegations.isChild(threadId))throw new Error('子任务不能继续派生会话');
   const source=typeof args.threadId==='string'?args.threadId:threadId;
   const cutoff=typeof args.messageId==='string'?args.messageId:this.threads.listMessages(source).filter(message=>message.turnStatus==='completed').at(-1)?.id;
   if(!cutoff)throw new Error('没有可分叉的已完成消息');
   const fork=this.threads.forkThread(source,{upToMessageId:cutoff,title:typeof args.title==='string'?args.title:undefined});
   const levels:PermissionMode[]=['read_only','approval_required','auto_accept_edits','full_access'];
   const updated=this.threads.updateThread(fork.id,{permissionMode:levels[Math.min(levels.indexOf(mode),levels.indexOf(fork.permissionMode??'full_access'))]});
   this.delegations.adoptFork(threadId,fork.id);return {thread:updated,started:false};
  }
  if(name==='thread_transfer'&&args.action==='merge_back'){
   const target=String(args.threadId??this.db.sqlite.prepare('SELECT parent_thread_id FROM v2_delegations WHERE child_thread_id=?').get(threadId)?.parent_thread_id??'');
   if(!target||target===threadId)throw new Error('请选择汇总回的目标会话');
   if(this.delegations.isChild(threadId)&&!this.db.sqlite.prepare('SELECT 1 FROM v2_delegations WHERE child_thread_id=? AND parent_thread_id=?').get(threadId,target))throw new Error('子任务只能汇总回父对话');
   const last=this.threads.listMessages(threadId).filter(message=>message.authorKind==='agent'&&message.turnStatus==='completed').at(-1);
   const summary=typeof args.summary==='string'?args.summary:last?.body;if(!summary?.trim())throw new Error('请先提供汇总内容');
   const source=this.threads.getThread(threadId)!;const key=typeof args.clientRequestId==='string'?args.clientRequestId:'merge-back:'+createHash('sha256').update(threadId+target+summary).digest('hex');
   return this.delegations.send(threadId,target,'来自会话「'+source.title+'」的汇总：\n'+summary.slice(0,48000)+'\n工作树：'+(source.workspacePath??'未绑定')+'\n分支：'+(source.branchName??'无'),key);
  }
  throw new Error('不支持的会话操作');
 }
 private bounded(rows:Record<string,unknown>[],value:unknown,offsetValue:unknown){
  let budget=Math.max(1000,Math.min(48000,Number(value)||16000));const messages:Record<string,unknown>[]=[];let nextSeq:number|undefined;let nextTextOffset:number|undefined;const offset=Math.max(0,Number(offsetValue)||0);
  for(const row of rows){const start=messages.length===0?offset:0;const original=String(row.body);const body=original.slice(start);if(budget<=0){nextSeq=Number(row.seq);break;}const text=body.slice(0,budget);budget-=text.length;messages.push({...row,body:text,truncated:text.length<body.length});if(text.length<body.length){nextSeq=Number(row.seq);nextTextOffset=start+text.length;break;}}
  return {messages,nextSeq:nextSeq??(messages.length?Number(messages.at(-1)!.seq)+1:undefined),nextTextOffset};
 }
}
