import { createHash, randomUUID } from 'node:crypto';
import type { DuolaWorkDatabase } from './db.js';
import type { ThreadEngine } from './threads.js';
import { gitPush } from './git-workspace.js';
import { runGitHub, parseGitHubJson, repositoryName, githubNumber, githubText, githubError, githubUrl,
  resolveRepository, withGitHubInput, type GitHubExecutor } from './github-cli.js';

type LinkedPullRequest = {id:string;threadId:string;repository:string;number:number;url:string;state:string;
  headSha:string|null;watchUntil:'off'|'checks'|'merged';checksPassed:number;checksFailed:number;checksPending:number;unresolved:number};
const fields='isDraft,id,number,title,url,state,body,headRefOid,headRefName,baseRefName,statusCheckRollup,comments,reviews,mergeStateStatus,mergeable';
const failed=new Set(['FAILURE','CANCELLED','TIMED_OUT','ACTION_REQUIRED','ERROR','STARTUP_FAILURE','STALE']);
const passed=new Set(['SUCCESS','NEUTRAL','SKIPPED']);
export function checkSummary(pr:any) {
  let checksPassed=0,checksFailed=0,checksPending=0;
  for(const check of pr.statusCheckRollup??[]) {
    const state=String(check.conclusion||check.state||check.status||'').toUpperCase();
    if(passed.has(state))checksPassed++;else if(failed.has(state))checksFailed++;else checksPending++;
  }
  return {checksPassed,checksFailed,checksPending,unresolved:(pr.threads??[]).filter((thread:any)=>!thread.isResolved).length};
}
function watchSnapshot(pr:any) {
  const summary=checkSummary(pr);
  const value={head:pr.headRefOid,state:pr.state,mergeable:pr.mergeable,mergeStateStatus:pr.mergeStateStatus,
    checks:(pr.statusCheckRollup??[]).map((check:any)=>[check.name??check.context,check.status,check.state,check.conclusion]).sort(),
    comments:(pr.comments??[]).map((comment:any)=>[comment.id,comment.updatedAt,comment.createdAt]),
    threads:(pr.threads??[]).map((thread:any)=>[thread.id,thread.isResolved,thread.comments?.nodes?.at(-1)?.id])};
  return {...summary,digest:createHash('sha256').update(JSON.stringify(value)).digest('hex')};
}

export class PullRequests {
  private timer?:NodeJS.Timeout;
  private polling=false;
  private closed=false;
  public onSettle?:(threadId:string)=>void;
  public paused=()=>false;
  private readonly abort=new AbortController();
  readonly run:GitHubExecutor;
  constructor(private readonly db:DuolaWorkDatabase,private readonly threads:ThreadEngine,
    run:GitHubExecutor=runGitHub) {this.run=(cwd,args)=>run(cwd,args,this.abort.signal);this.ensureTimer();}
  close(){this.closed=true;this.abort.abort();clearInterval(this.timer);}
  list(threadId:string):LinkedPullRequest[] {
    return this.db.sqlite.prepare('SELECT * FROM v2_thread_pull_requests WHERE thread_id=? ORDER BY created_at').all(threadId).map(row=>{
      let summary:any={};try{summary=JSON.parse(String(row.last_comment_cursor||'{}'));}catch{}
      return {id:String(row.id),threadId:String(row.thread_id),repository:String(row.repository),number:Number(row.number),url:String(row.url),
        state:String(row.last_known_state??'open').toLowerCase(),headSha:row.last_head_sha?String(row.last_head_sha):null,
        watchUntil:row.watch_until as LinkedPullRequest['watchUntil'],checksPassed:summary.checksPassed??0,checksFailed:summary.checksFailed??0,
        checksPending:summary.checksPending??0,unresolved:summary.unresolved??0};
    });
  }
  private cwd(threadId:string) {
    const thread=this.threads.executionThread(threadId);
    if(!thread?.workspacePath||thread.workspaceNodeId)throw githubError(409,'请先绑定本机项目工作目录');
    return thread.workspacePath;
  }
  async repository(threadId:string,repository?:unknown){return resolveRepository(this.run,this.cwd(threadId),repository);}
  async read(threadId:string,repository:string,number:number,include:string[]=['body','checks','comments','threads']) {
    const cwd=this.cwd(threadId);repository=repositoryName(repository);number=githubNumber(number);
    const pr=parseGitHubJson(await this.run(cwd,['pr','view',String(number),'--repo',repository,'--json',fields]));
    if(include.includes('threads'))pr.threads=await this.reviewThreads(cwd,repository,number);
    if(include.includes('diff')) {
      const diff=await this.run(cwd,['pr','diff',String(number),'--repo',repository,'--color','never']);
      pr.diff=diff.slice(0,200*1024);pr.diffTruncated=diff.length>200*1024;
    }
    if(!include.includes('body'))delete pr.body;
    if(!include.includes('checks'))delete pr.statusCheckRollup;
    if(!include.includes('comments')){delete pr.comments;delete pr.reviews;}
    return {...pr,...checkSummary(pr)};
  }
  private async reviewThreads(cwd:string,repository:string,number:number) {
    const [owner,name]=repository.split('/');const result:any[]=[];let cursor:string|null=null;
    do {
      const query='query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){nodes{id,isResolved,isOutdated,path,line,comments(first:100){nodes{id,body,url,createdAt,author{login}},pageInfo{hasNextPage,endCursor}}},pageInfo{hasNextPage,endCursor}}}}}';
      const args:string[]=['api','graphql','-f','query='+query,'-f','owner='+owner,'-f','name='+name,'-F','number='+number,...(cursor?['-f','cursor='+cursor]:[])];
      const page:any=parseGitHubJson(await this.run(cwd,args)).data?.repository?.pullRequest?.reviewThreads;
      if(!page)throw new Error('无法读取 PR 评审线程');
      for(const thread of page.nodes){
        let comments=thread.comments;
        while(comments?.pageInfo?.hasNextPage){
          const query='query($id:ID!,$cursor:String!){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$cursor){nodes{id,body,url,createdAt,author{login}},pageInfo{hasNextPage,endCursor}}}}}';
          const next:any=parseGitHubJson(await this.run(cwd,['api','graphql','-f','query='+query,'-f','id='+thread.id,'-f','cursor='+comments.pageInfo.endCursor])).data?.node?.comments;
          if(!next)throw new Error('无法读取后续评审评论');
          thread.comments.nodes.push(...next.nodes);comments=next;
          if(thread.comments.nodes.length>=2000&&next.pageInfo.hasNextPage)throw githubError(413,'评审评论过多，请在 GitHub 上继续查看');
        }
      }
      result.push(...page.nodes);
      if(result.length>=2000&&page.pageInfo.hasNextPage)throw githubError(413,'评审线程过多，请在 GitHub 上继续查看');
      cursor=page.pageInfo.hasNextPage?page.pageInfo.endCursor:null;
    }while(cursor);
    return result;
  }
  async link(threadId:string,repository:string,number:number) {
    const pr=await this.read(threadId,repository,number);
    const now=new Date().toISOString();const snapshot=watchSnapshot(pr);
    this.db.sqlite.prepare(`INSERT INTO v2_thread_pull_requests(id,thread_id,repository,number,url,last_known_state,last_head_sha,last_comment_cursor,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(thread_id,repository,number) DO UPDATE SET url=excluded.url,last_known_state=excluded.last_known_state,
      last_head_sha=excluded.last_head_sha,last_comment_cursor=excluded.last_comment_cursor,updated_at=excluded.updated_at`)
      .run('pr_'+randomUUID(),threadId,repository,number,pr.url,String(pr.state).toLowerCase(),pr.headRefOid,JSON.stringify(snapshot),now,now);
    this.changed(threadId);return this.list(threadId).find(item=>item.repository===repository&&item.number===number)!;
  }
  unlink(threadId:string,repository:string,number:number) {
    this.db.sqlite.prepare('DELETE FROM v2_thread_pull_requests WHERE thread_id=? AND repository=? AND number=?').run(threadId,repositoryName(repository),githubNumber(number));
    this.changed(threadId);this.ensureTimer();return{ok:true};
  }
  unwatchThread(threadId:string):void {
    const result=this.db.sqlite.prepare("UPDATE v2_thread_pull_requests SET watch_until='off',updated_at=? WHERE thread_id=? AND watch_until!='off'")
      .run(new Date().toISOString(),threadId);
    this.ensureTimer();
    if(result.changes>0)this.changed(threadId);
  }
  async create(threadId:string,args:Record<string,unknown>) {
    const cwd=this.cwd(threadId);const repository=await this.repository(threadId,args.repository);
    await gitPush(cwd,true);
    const flags=['pr','create','--repo',repository,'--title',githubText(args.title,250),
      ...(typeof args.base==='string'?['--base',githubText(args.base,200)]:[]),...(args.draft===true?['--draft']:[])];
    const response=await withGitHubInput(githubText(args.body??''),file=>this.run(cwd,[...flags,'--body-file',file]));
    const created=githubUrl(response,repository,'pull');await this.link(threadId,repository,created.number);return created;
  }
  async update(threadId:string,repository:string,number:number,args:Record<string,unknown>) {
    const flags=['pr','edit',String(githubNumber(number)),'--repo',repositoryName(repository),
      ...(args.title!==undefined?['--title',githubText(args.title,250)]:[]),...(args.base!==undefined?['--base',githubText(args.base,200)]:[])];
    if(args.body===undefined&&flags.length===5)throw githubError(400,'请输入要更新的标题、正文或目标分支');
    if(args.body!==undefined)await withGitHubInput(githubText(args.body),file=>this.run(this.cwd(threadId),[...flags,'--body-file',file]));
    else await this.run(this.cwd(threadId),flags);
    this.changed(threadId);return{ok:true};
  }
  private async expectedHead(threadId:string,repository:string,number:number,expected:unknown) {
    if(typeof expected!=='string'||! /^[a-f0-9]{40,64}$/i.test(expected))throw githubError(409,'评审或合并前请先读取当前提交，并传入 expectedHeadSha');
    const pr=await this.read(threadId,repository,number,[]);
    if(pr.headRefOid!==expected)throw githubError(409,'PR 已有新提交，请重新读取后再评审或合并');
    return pr;
  }
  async review(threadId:string,repository:string,number:number,args:Record<string,unknown>) {
    await this.expectedHead(threadId,repository,number,args.expectedHeadSha);
    const event=String(args.event??'COMMENT').toUpperCase();
    if(!['APPROVE','COMMENT','REQUEST_CHANGES'].includes(event))throw githubError(400,'无效的评审结果');
    await withGitHubInput(JSON.stringify({commit_id:args.expectedHeadSha,event,body:githubText(args.body??'')}),file=>
      this.run(this.cwd(threadId),['api',`repos/${repositoryName(repository)}/pulls/${githubNumber(number)}/reviews`,'--method','POST','--input',file]));
    this.changed(threadId);return{ok:true,headSha:args.expectedHeadSha};
  }
  async merge(threadId:string,repository:string,number:number,args:Record<string,unknown>) {
    await this.expectedHead(threadId,repository,number,args.expectedHeadSha);
    const method=String(args.method??'squash');
    if(!['merge','squash','rebase'].includes(method))throw githubError(400,'无效的合并方式');
    await this.run(this.cwd(threadId),['pr','merge',String(number),'--repo',repositoryName(repository),'--'+method,
      '--match-head-commit',String(args.expectedHeadSha),...(args.auto===true?['--auto']:[])]);
    const linked=await this.link(threadId,repository,number);
    if(linked.state==='merged'||linked.state==='closed')this.onSettle?.(threadId);
    else if(args.auto===true)await this.watch(threadId,repository,number,'merged');
    return{ok:true};
  }
  async respond(threadId:string,repository:string,number:number,args:Record<string,unknown>) {
    const cwd=this.cwd(threadId);
    if(args.threadId) {
      const threads=await this.reviewThreads(cwd,repositoryName(repository),githubNumber(number));
      const thread=threads.find(item=>item.id===args.threadId);
      if(!thread)throw githubError(403,'评审线程不属于此 PR');
      const action=String(args.action??'reply');
      const mutation=action==='resolve'?'resolveReviewThread':action==='reopen'?'unresolveReviewThread':action==='reply'?'addPullRequestReviewThreadReply':'';
      if(!mutation)throw githubError(400,'无效的评审线程操作');
      const query=action==='reply'
        ? 'mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id,url}}}'
        : `mutation($id:ID!){${mutation}(input:{threadId:$id}){thread{id,isResolved}}}`;
      await withGitHubInput(JSON.stringify({query,variables:{id:thread.id,...(action==='reply'?{body:githubText(args.body)}:{})}}),
        file=>this.run(cwd,['api','graphql','--input',file]));
    }else await withGitHubInput(githubText(args.body),file=>this.run(cwd,['pr','comment',String(githubNumber(number)),
      '--repo',repositoryName(repository),'--body-file',file]));
    this.changed(threadId);return{ok:true};
  }
  async ci(threadId:string,repository:string,args:Record<string,unknown>,rerun=false) {
    const id=githubNumber(args.runId);const repo=repositoryName(repository);
    if(rerun) {await this.run(this.cwd(threadId),['run','rerun',String(id),'--repo',repo,...(args.failedOnly!==false?['--failed']:[])]);return{ok:true};}
    const logs=await this.run(this.cwd(threadId),['run','view',String(id),'--repo',repo,args.all===true?'--log':'--log-failed',
      ...(args.jobId?['--job',String(githubNumber(args.jobId))]:[])]);
    return{logs:githubText(logs.slice(-64*1024),64*1024),truncated:logs.length>64*1024};
  }
  async watch(threadId:string,repository:string,number:number,until:'off'|'checks'|'merged') {
    if(!['off','checks','merged'].includes(until))throw githubError(400,'请选择等待检查完成或合并');
    if(until!=='off'){
      const linked=await this.link(threadId,repository,number);
      if(linked.state!=='open'){await this.watch(threadId,repository,number,'off');return{ok:true,until:'off',alreadySettled:true};}
    }
    this.db.sqlite.prepare('UPDATE v2_thread_pull_requests SET watch_until=? WHERE thread_id=? AND repository=? AND number=?')
      .run(until,threadId,repositoryName(repository),githubNumber(number));
    this.ensureTimer();this.changed(threadId);return{ok:true,until};
  }
  private changed(threadId:string){this.threads.emit({type:'thread.pr_updated',threadId,payload:this.list(threadId)});}
  private ensureTimer(){
    const active=this.db.sqlite.prepare("SELECT 1 FROM v2_thread_pull_requests WHERE watch_until!='off' LIMIT 1").get();
    if(active&&!this.timer&&!this.closed)this.timer=setInterval(()=>{void this.poll().catch(()=>{});},45_000).unref();
    if(!active&&this.timer){clearInterval(this.timer);this.timer=undefined;}
  }
  public async poll(){
    if(this.closed||this.polling||this.paused())return;
    this.polling=true;
    try {
      const records=this.db.sqlite.prepare("SELECT * FROM v2_thread_pull_requests WHERE watch_until!='off'").all();
      for(const row of records) {
        if(this.closed||this.paused())break;
        const threadId=String(row.thread_id);
        if(this.threads.executionThread(threadId)?.status!=='active'){
          this.db.sqlite.prepare("UPDATE v2_thread_pull_requests SET watch_until='off' WHERE id=?").run(row.id);continue;
        }
        try {
          const pr=await this.read(threadId,String(row.repository),Number(row.number));
          if(this.closed)break;
          const snapshot=watchSnapshot(pr);
          const state=String(pr.state).toLowerCase();let previous:any={};try{previous=JSON.parse(String(row.last_comment_cursor||'{}'));}catch{}
          const settled=state==='merged'||state==='closed'||row.watch_until==='checks'&&
            snapshot.checksPending===0&&snapshot.checksPassed+snapshot.checksFailed>0;
          this.db.inTransaction(()=>{
            if(previous.digest&&previous.digest!==snapshot.digest) {
              const body=`PR #${row.number} 状态已变化。仓库 ${row.repository}，状态 ${state}，当前提交 ${pr.headRefOid}。检查通过 ${snapshot.checksPassed}，失败 ${snapshot.checksFailed}，等待 ${snapshot.checksPending}，未解决评审 ${snapshot.unresolved}。请读取 PR 的新状态后继续处理。`;
              this.threads.queue.enqueue(threadId,{body,clientRequestId:'pr-watch:'+row.id+':'+snapshot.digest});
            }
            this.db.sqlite.prepare(`UPDATE v2_thread_pull_requests SET last_known_state=?,last_head_sha=?,last_comment_cursor=?,
              last_checked_at=?,updated_at=?,watch_until=? WHERE id=?`).run(state,pr.headRefOid,JSON.stringify(snapshot),new Date().toISOString(),
                new Date().toISOString(),settled?'off':row.watch_until,row.id);
          });
          this.changed(threadId);if(settled)this.onSettle?.(threadId);
        }catch(error){if(!this.closed)this.threads.emit({type:'thread.pr_error',threadId,payload:{message:(error as Error).message}});}
      }
    }finally{this.polling=false;this.ensureTimer();}
  }
}
