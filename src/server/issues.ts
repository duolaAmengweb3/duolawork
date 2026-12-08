import {randomUUID} from 'node:crypto';
import type {DuolaWorkDatabase} from './db.js';
import type {ThreadEngine} from './threads.js';
import {runGitHub,parseGitHubJson,repositoryName,githubNumber,githubText,githubError,githubUrl,
  withGitHubInput,resolveRepository,type GitHubExecutor} from './github-cli.js';

export class Issues {
  constructor(private readonly db:DuolaWorkDatabase,private readonly threads:ThreadEngine,private readonly run:GitHubExecutor=runGitHub){}
  private cwd(threadId:string){const thread=this.threads.executionThread(threadId);if(!thread?.workspacePath||thread.workspaceNodeId)throw githubError(409,'请先绑定本机项目工作目录');return thread.workspacePath;}
  private changed(threadId:string){this.threads.emit({type:'thread.pr_updated',threadId});}
  listLinked(threadId:string){return this.db.sqlite.prepare('SELECT repository,number,url,title,last_known_state AS state FROM v2_thread_issues WHERE thread_id=? ORDER BY created_at').all(threadId);}
  async tool(threadId:string,name:string,args:Record<string,unknown>){
    if(name==='list_thread_issues')return{issues:this.listLinked(threadId)};
    const cwd=this.cwd(threadId);const repository=await resolveRepository(this.run,cwd,args.repository);
    if(name==='list_issues')return{issues:parseGitHubJson(await this.run(cwd,['issue','list','--repo',repository,'--json','number,title,state,url,labels,updatedAt',
      '--limit',String(Math.max(1,Math.min(100,Number(args.limit)||30))),
      ...(typeof args.state==='string'&&['open','closed','all'].includes(args.state)?['--state',args.state]:[]),
      ...(typeof args.query==='string'?['--search',githubText(args.query,1000)]:[])]))};
    if(name==='create_issue'){
      const output=await withGitHubInput(githubText(args.body??''),file=>this.run(cwd,['issue','create','--repo',repository,
        '--title',githubText(args.title,250),'--body-file',file]));
      const created=githubUrl(output,repository,'issues');await this.tool(threadId,'link_issue',{repository,number:created.number});return created;
    }
    const number=githubNumber(args.number);
    if(name==='unlink_issue'){
      this.db.sqlite.prepare('DELETE FROM v2_thread_issues WHERE thread_id=? AND repository=? AND number=?').run(threadId,repository,number);
      this.changed(threadId);return{ok:true};
    }
    if(name==='comment_on_issue'){
      await withGitHubInput(githubText(args.body),file=>this.run(cwd,['issue','comment',String(number),'--repo',repository,'--body-file',file]));
      this.changed(threadId);return{ok:true};
    }
    if(name==='set_issue_state'){
      if(!['open','closed'].includes(String(args.state)))throw githubError(400,'请选择打开或关闭');
      await this.run(cwd,['issue',args.state==='open'?'reopen':'close',String(number),'--repo',repository]);
      this.db.sqlite.prepare('UPDATE v2_thread_issues SET last_known_state=? WHERE thread_id=? AND repository=? AND number=?').run(String(args.state),threadId,repository,number);
      this.changed(threadId);return{ok:true};
    }
    const issue=parseGitHubJson(await this.run(cwd,['issue','view',String(number),'--repo',repository,'--json','number,title,body,state,url,comments,labels,assignees,createdAt,updatedAt']));
    if(name==='link_issue'){
      this.db.sqlite.prepare(`INSERT INTO v2_thread_issues(id,thread_id,repository,number,url,title,last_known_state,created_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(thread_id,repository,number) DO UPDATE SET title=excluded.title,last_known_state=excluded.last_known_state`)
        .run('issue_'+randomUUID(),threadId,repository,number,issue.url,issue.title,String(issue.state).toLowerCase(),new Date().toISOString());this.changed(threadId);
    }else if(name!=='read_issue')throw githubError(400,'无效的 Issue 操作');
    return issue;
  }
}
