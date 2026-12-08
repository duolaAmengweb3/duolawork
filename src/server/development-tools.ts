import type {DynamicToolDefinition, TurnDispatchInput} from './drivers/types.js';
import type {PermissionMode} from '../shared/types.js';
import type {ThreadEngine} from './threads.js';
import type {PullRequests} from './pull-requests.js';
import type {Issues} from './issues.js';
import {githubError,githubNumber,githubText,parseGitHubJson} from './github-cli.js';

import {redactSecrets} from './drivers/types.js';

const str={type:'string'};const number={type:'integer'};const bool={type:'boolean'};
const repository={...str,description:'owner/repository，不填使用当前项目'};
const pr={repository,number};
const body={...str,description:'正文，保留 Markdown 与换行'};
const definitions:[string,string,Record<string,unknown>,string[]?][]=[
 ['pull_request_list','列出当前项目的 PR。',{repository,state:{type:'string',enum:['open','closed','merged','all']},query:str,limit:number}],
 ['pull_request_read','读取 PR 正文、检查、评审线程、评论或差异。',{...pr,include:{type:'array',items:{type:'string',enum:['body','checks','threads','comments','diff']}}},['number']],
 ['pull_request_create','推送当前分支并新建 PR，自动关联此对话。',{repository,title:str,body,base:str,draft:bool},['title']],
 ['pull_request_update','更新 PR 标题、正文或目标分支。',{...pr,title:str,body,base:str},['number']],
 ['pull_request_respond','回复 PR 评论，或回复、解决、重开一个评审线程。',{...pr,threadId:str,action:{type:'string',enum:['reply','resolve','reopen']},body},['number']],
 ['pull_request_review','提交评审。必须传刚读取的提交 SHA，避免评审错误版本。',{...pr,expectedHeadSha:str,event:{type:'string',enum:['COMMENT','APPROVE','REQUEST_CHANGES']},body},['number','expectedHeadSha']],
 ['pull_request_merge','按指定提交合并 PR。新提交出现时拒绝。',{...pr,expectedHeadSha:str,method:{type:'string',enum:['merge','squash','rebase']},auto:bool},['number','expectedHeadSha']],
 ['link_pull_request','将已有 PR 关联到此对话。',pr,['number']],
 ['unlink_pull_request','取消此对话与 PR 的关联。',pr,['number']],
 ['list_thread_pull_requests','列出此对话关联的 PR 与缓存的检查状态。',{}],
 ['ci_logs','读取一次 CI 运行的失败日志，all 可读取完整日志尾部。',{repository,runId:number,jobId:number,all:bool},['runId']],
 ['ci_rerun','重跑一次 CI，默认仅失败任务。',{repository,runId:number,failedOnly:bool},['runId']],
 ['watch_pull_request','后台每 45 秒检查，只有真实变化才通知当前对话。',{...pr,until:{type:'string',enum:['checks','merged']}},['number','until']],
 ['unwatch_pull_request','停止此对话对 PR 的后台检查。',pr,['number']],
 ['thread_worktree_status','查看此对话的工作树与分支。',{}],
 ['thread_worktree_list','列出当前项目已有的工作树。',{}],
 ['thread_worktree_handoff','为当前对话建立独立工作树。当前执行回合从下一轮使用新目录，请先结束本轮。',{branch:str,baseRef:str,startFromOrigin:bool},['branch']],
 ['list_issues','列出项目 Issue。',{repository,state:{type:'string',enum:['open','closed','all']},query:str,limit:number}],
 ['read_issue','读取一个 Issue。',pr,['number']],
 ['create_issue','在 GitHub 创建 Issue。',{repository,title:str,body},['title']],
 ['comment_on_issue','给 Issue 添加评论。',{...pr,body},['number','body']],
 ['set_issue_state','打开或关闭 Issue。',{...pr,state:{type:'string',enum:['open','closed']}},['number','state']],
 ['link_issue','将已有 Issue 关联此对话。',pr,['number']],
 ['unlink_issue','取消此对话与 Issue 的关联。',pr,['number']],
 ['list_thread_issues','列出此对话关联的 Issue。',{}]
];
export const DEVELOPMENT_TOOLS:DynamicToolDefinition[]=definitions.map(([name,description,properties,required])=>({name,description,
 inputSchema:{type:'object',properties,required:required??[],additionalProperties:false}}));
export const DEVELOPMENT_TOOL_NAMES=new Set(DEVELOPMENT_TOOLS.map(tool=>tool.name));
const externalWrites=new Set(['pull_request_create','pull_request_update','pull_request_respond','pull_request_review','pull_request_merge',
 'ci_rerun','create_issue','comment_on_issue','set_issue_state','thread_worktree_handoff']);
const issueNames=new Set(['list_issues','read_issue','create_issue','comment_on_issue','set_issue_state','link_issue','unlink_issue','list_thread_issues']);

export class DevelopmentTools {
 constructor(readonly threads:ThreadEngine,readonly pulls:PullRequests,readonly issues:Issues){}
 async tool(threadId:string,name:string,args:Record<string,unknown>,mode:PermissionMode='full_access',approve?:TurnDispatchInput['onApproval'],alive=()=>true){
  if(!DEVELOPMENT_TOOL_NAMES.has(name))throw githubError(400,'未注册的项目工具');
  if(mode==='read_only')throw githubError(403,'只读回合不可执行项目工具');
  if(externalWrites.has(name)&&mode!=='full_access'){
   const choice=await approve?.({kind:'permission',title:'确认项目操作',summary:DEVELOPMENT_TOOLS.find(tool=>tool.name===name)!.description,
    detail:redactSecrets(JSON.stringify(args),8000),options:[{id:'cancel',label:'取消',allow:false},{id:'allow_once',label:'允许这一次',allow:true}]});
   if(choice!=='allow_once')throw githubError(403,'项目操作未获批准');
  }
  if(!alive())throw githubError(409,'原回合已结束或权限已变化，请重新操作');
  if(name==='list_thread_pull_requests')return{pullRequests:this.pulls.list(threadId)};
  if(name.startsWith('thread_worktree_')){
   if(name==='thread_worktree_handoff')return this.threads.handoffWorktree(threadId,{branch:String(args.branch??''),baseRef:typeof args.baseRef==='string'?args.baseRef:undefined,startFromOrigin:args.startFromOrigin===true},true);
   return this.threads.worktreeStatus(threadId);
  }
  if(issueNames.has(name))return this.issues.tool(threadId,name,args);
  const repository=await this.pulls.repository(threadId,args.repository);
  if(name==='pull_request_list'){
   const cwd=this.threads.executionThread(threadId)!.workspacePath!;
   return{pullRequests:parseGitHubJson(await this.pulls.run(cwd,['pr','list','--repo',repository,'--json','number,title,url,state,headRefOid,isDraft',
    '--limit',String(Math.max(1,Math.min(100,Number(args.limit)||30))),
    ...(typeof args.state==='string'&&['open','closed','merged','all'].includes(args.state)?['--state',args.state]:[]),
    ...(typeof args.query==='string'?['--search',githubText(args.query,1000)]:[])]))};
  }
  if(name==='pull_request_create')return this.pulls.create(threadId,args);
  if(name==='ci_logs'||name==='ci_rerun')return this.pulls.ci(threadId,repository,args,name==='ci_rerun');
  const id=githubNumber(args.number);
  if(name==='pull_request_read')return this.pulls.read(threadId,repository,id,Array.isArray(args.include)?args.include.map(String):undefined);
  if(name==='link_pull_request')return this.pulls.link(threadId,repository,id);
  if(name==='unlink_pull_request')return this.pulls.unlink(threadId,repository,id);
  if(name==='watch_pull_request'||name==='unwatch_pull_request')return this.pulls.watch(threadId,repository,id,name==='unwatch_pull_request'?'off':args.until as 'checks'|'merged');
  if(name==='pull_request_update')return this.pulls.update(threadId,repository,id,args);
  if(name==='pull_request_review')return this.pulls.review(threadId,repository,id,args);
  if(name==='pull_request_merge')return this.pulls.merge(threadId,repository,id,args);
  if(name==='pull_request_respond')return this.pulls.respond(threadId,repository,id,args);
  throw githubError(400,'未实现的项目操作');
 }
}
