import { randomUUID } from 'node:crypto';
import { Ajv } from 'ajv';
import type { DuolaWorkDatabase } from './db.js';
import type { ThreadEngine } from './threads.js';
import type { DriverRegistry } from './drivers/registry.js';
import { isExcludedClaudeVps, type PermissionMode, type ThreadMessageRecord } from '../shared/types.js';

const roles = ['implementation','research','review','design','test','general'];
const permissions: PermissionMode[] = ['read_only','approval_required','auto_accept_edits','full_access'];
const activeSql = "(status IN ('working','waiting_for_children') OR stop_pending=1)";
const fail = (message: string, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });

export class Delegations {
  private closed = false;
  private readonly unsubscribe: () => void;
  private readonly preparing = new Set<Promise<void>>();
  public onCancelChild?: (childThreadId: string) => void;
  constructor(private readonly db: DuolaWorkDatabase, private readonly threads: ThreadEngine, private readonly registry: DriverRegistry) {
    db.sqlite.exec(`CREATE TABLE IF NOT EXISTS v2_delegations(
      id TEXT PRIMARY KEY, parent_thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
      parent_attempt_id TEXT,child_thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,
      title TEXT NOT NULL,role TEXT NOT NULL,member_id TEXT NOT NULL REFERENCES v2_members(id),model_json TEXT,
      isolation TEXT NOT NULL DEFAULT 'shared',worktree_path TEXT,branch_name TEXT,status TEXT NOT NULL DEFAULT 'working',
      summary TEXT,output_schema_json TEXT,output_json TEXT,created_at TEXT NOT NULL,settled_at TEXT,notified_at TEXT,
      stop_pending INTEGER NOT NULL DEFAULT 0,client_request_id TEXT,UNIQUE(parent_thread_id,client_request_id)
    ); CREATE INDEX IF NOT EXISTS idx_delegations_parent ON v2_delegations(parent_thread_id,status);
       CREATE UNIQUE INDEX IF NOT EXISTS idx_delegations_child ON v2_delegations(child_thread_id);`);
    this.unsubscribe = threads.subscribe(event => {
      if(!this.closed&&event.type==='thread.updated'&&event.threadId)this.deliverPending(event.threadId);
      if (this.closed || !event.threadId || !['thread.message_updated','thread.message'].includes(event.type)) return;
      const message = event.payload as ThreadMessageRecord | undefined;
      if (message?.authorKind === 'agent' && ['completed','failed','canceled'].includes(message.turnStatus)) {this.finishChild(message);this.deliverPending(message.threadId);}
    });
    // Native attempts are reconciled by DriverRegistry after startup. Completed messages
    // can already be returned now; a preparation interrupted before dispatch cannot be resumed safely.
    for (const row of this.rows("status IN ('working','waiting_for_children')")) {
      const last = threads.listMessages(String(row.child_thread_id)).filter(m=>m.authorKind==='agent').at(-1);
      if (last && ['completed','failed','canceled'].includes(last.turnStatus)) this.finishChild(last);
      else if (!last) this.settle(String(row.id), 'failed', '后台重启前未开始执行，请重新派发');
    }
    this.deliverPending();
  }
  private deliverPending(parentId?:string){
    for(const row of this.rows("status IN ('completed','failed') AND notified_at IS NULL"+(parentId?' AND parent_thread_id=?':''),...(parentId?[parentId]:[])))this.deliver(row);
  }
  get pendingCount() {return this.rows(activeSql).length+this.preparing.size;}
  limit() { return Math.max(1,Math.min(6,Number(this.db.getSetting('delegations.maxConcurrent',3))||3)); }
  setLimit(value: unknown) {
    if (!Number.isInteger(value) || Number(value)<1 || Number(value)>6) throw fail('并发上限应为 1 到 6',400);
    this.db.setSetting('delegations.maxConcurrent',value);return { maxConcurrent:value };
  }
  isChild(threadId: string) { return Boolean(this.db.sqlite.prepare('SELECT 1 FROM v2_delegations WHERE child_thread_id=?').get(threadId)); }
  private rows(where: string, ...args: string[]) { return this.db.sqlite.prepare('SELECT * FROM v2_delegations WHERE '+where+' ORDER BY created_at').all(...args); }
  private view(row: Record<string,unknown>) {
    return { taskId:row.id,parentThreadId:row.parent_thread_id,childThreadId:row.child_thread_id,title:row.title,role:row.role,
      memberId:row.member_id,model:row.model_json?JSON.parse(String(row.model_json)):null,isolation:row.isolation,
      worktreePath:row.worktree_path,branchName:row.branch_name,status:row.status,summary:row.summary,
      output:row.output_json?JSON.parse(String(row.output_json)):null,stopPending:Boolean(row.stop_pending),createdAt:row.created_at,settledAt:row.settled_at };
  }
  list(parentThreadId: string) { return this.rows('parent_thread_id=?',parentThreadId).map(row=>this.view(row)); }
  status(parentThreadId: string, taskId: unknown) {
    const row=this.db.sqlite.prepare('SELECT * FROM v2_delegations WHERE id=? AND parent_thread_id=?').get(String(taskId),parentThreadId);
    if (!row) throw fail('此对话没有这个子任务',404);return this.view(row);
  }
  private availableMembers(threadId:string){
    const parent=this.threads.getThread(threadId);
    return this.db.listMembers().filter(member=>{
      if(member.status!=='ready'||!member.capabilities.supportsIsolatedSessions||isExcludedClaudeVps(member))return false;
      if(!parent?.workspacePath)return true;
      if(parent.workspaceNodeId)return member.driverKind==='remote-node'&&(member.nodeId||member.config.nodeId)===parent.workspaceNodeId;
      return member.location==='local'&&['codex-app-server','claude-cli','acp-stdio','mock'].includes(member.driverKind);
    });
  }
  capabilities(threadId: string) {
    const members=this.availableMembers(threadId);const parent=this.db.sqlite.prepare('SELECT parent_thread_id FROM v2_delegations WHERE child_thread_id=?').get(threadId);
    return { maxConcurrent:this.limit(),maxDepth:1,canDelegate:!parent&&members.length>0,parentThreadId:parent?String(parent.parent_thread_id):null,active:this.rows('parent_thread_id=? AND '+activeSql,threadId).length,
      members:members.map(m=>({id:m.id,name:m.name,driver:m.driverKind,location:m.location,maxConcurrentRuns:m.capabilities.maxConcurrentRuns})) };
  }
  async delegate(parentThreadId: string, args: Record<string,unknown>, attemptId?: string) {
    if (this.closed) throw fail('后台正在退出');
    if (this.isChild(parentThreadId)) throw fail('子任务不能继续派生子任务');
    const parent=this.threads.getThread(parentThreadId);if(!parent||parent.status!=='active')throw fail('父对话不存在或已归档',404);
    const task=typeof args.task==='string'?args.task.trim():'';if(!task||task.length>128000)throw fail('请输入有效的子任务内容',400);
    const key=typeof args.clientRequestId==='string'?args.clientRequestId.slice(0,160):null;
    if(key){const previous=this.db.sqlite.prepare('SELECT * FROM v2_delegations WHERE parent_thread_id=? AND client_request_id=?').get(parentThreadId,key);if(previous)return this.view(previous);}
    if(this.rows('parent_thread_id=? AND '+activeSql,parentThreadId).length>=this.limit()) return { limited:true,code:'concurrency_limit',maxConcurrent:this.limit(),message:'运行中的子任务已达到上限，请等待或停止现有任务' };
    const memberId=typeof args.memberId==='string'?args.memberId:parent.activeOwnerMemberId;
    const member=this.availableMembers(parentThreadId).find(member=>member.id===memberId);if(!member)throw fail('所选成员无法访问此工作区或不支持独立会话，请选择同一执行环境的成员',400);
    const role=String(args.role??'general');if(!roles.includes(role))throw fail('无效的子任务角色',400);
    const isolation=String(args.isolation??'shared');if(!['shared','worktree'].includes(isolation))throw fail('无效的工作区方式',400);
    if(isolation==='worktree'&&(!parent.workspacePath||parent.workspaceNodeId))throw fail('独立工作树需要本机 Git 项目');
    const parentMode=parent.interactionMode==='plan'?'read_only':parent.permissionMode??'full_access';const mode=String(args.permissionMode??parentMode) as PermissionMode;
    if(!permissions.includes(mode)||permissions.indexOf(mode)>permissions.indexOf(parentMode))throw fail('子任务权限不能高于父对话',403);
    const outputSchema=args.outputSchema;
    if(outputSchema!==undefined&&!['codex-app-server','claude-cli','acp-stdio','remote-node','mock'].includes(member.driverKind))throw fail('所选执行端不支持结构化子任务结果',400);
    if(outputSchema!==undefined){if(typeof outputSchema!=='object'||!outputSchema||JSON.stringify(outputSchema).length>16384)throw fail('输出格式必须是有效 JSON Schema',400);try{ajv.compile(outputSchema);}catch{throw fail('输出 JSON Schema 无效或包含外部引用',400);}}
    const title=String(args.title??task.slice(0,60)).trim().slice(0,100)||'子任务';const id='dlg_'+randomUUID();
    const child=this.db.inTransaction(()=>{
      // Reserve the slot before any model lookup, Git checkout or asynchronous dispatch.
      const child=this.threads.createThread({title,activeOwnerMemberId:memberId,projectId:parent.projectId,workspacePath:parent.workspacePath,
        workspaceNodeId:parent.workspaceNodeId,permissionMode:mode});
      this.db.sqlite.prepare(`INSERT INTO v2_delegations(id,parent_thread_id,parent_attempt_id,child_thread_id,title,role,member_id,isolation,
        output_schema_json,created_at,client_request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id,parentThreadId,attemptId??null,child.id,title,role,memberId,isolation,
        outputSchema===undefined?null:JSON.stringify(outputSchema),new Date().toISOString(),key);
      return child;
    });
    this.changed(parentThreadId);
    const preparation=(async()=>{
      try {
        if(typeof args.model==='string'){
          const preference=await this.registry.savePreference(child.id,member,args.model,typeof args.effort==='string'?args.effort:null);
          if(this.closed)return;
          this.db.sqlite.prepare('UPDATE v2_delegations SET model_json=? WHERE id=?').run(JSON.stringify(preference),id);
        }else{
          const preference=this.registry.getPreference(parent.id,member.id);if(preference){this.db.setSetting('inference:'+JSON.stringify([child.id,member.id]),preference);this.db.sqlite.prepare('UPDATE v2_delegations SET model_json=? WHERE id=?').run(JSON.stringify(preference),id);}
        }
        if(!this.running(id))return;
        if(isolation==='worktree'){
          await this.threads.handoffWorktree(child.id,{branch:'dw/delegate-'+id.slice(4,16),startFromOrigin:false});
          const current=this.threads.getThread(child.id)!;
          this.db.sqlite.prepare('UPDATE v2_delegations SET worktree_path=?,branch_name=? WHERE id=?').run(current.workspacePath??null,current.branchName??null,id);
        }
        if(!this.running(id))return;
        this.changed(parentThreadId);
        const body='你正在执行独立子任务。角色：'+role+'。只处理以下任务，完成后给出结果与验证。不要继续派生子任务。'+
          (outputSchema===undefined?'':'\n必须使用 submit_output 提交符合以下 JSON Schema 的结果：\n'+JSON.stringify(outputSchema))+'\n\n'+task;
        const result=await this.threads.sendUserMessage({threadId:child.id,body,idempotencyKey:'delegation:'+id});
        if(!this.closed)this.finishChild(result.agentMessage);
      }catch(error){if(!this.closed&&this.running(id))this.settle(id,'failed',(error as Error).message);}
    })();
    this.preparing.add(preparation);void preparation.finally(()=>this.preparing.delete(preparation));
    if(args.mode==='wait'){
      const deadline=Date.now()+Math.min(45000,Math.max(1,Number(args.timeoutMs)||30000));
      while(this.running(id)&&Date.now()<deadline&&!this.closed){if(this.threads.approvals.list(child.id).length)break;await new Promise(resolve=>setTimeout(resolve,50));}
    }
    return this.status(parentThreadId,id);
  }
  adoptFork(parentId: string, childId: string) {
    const child=this.threads.getThread(childId)!;
    this.db.sqlite.prepare(`INSERT INTO v2_delegations(id,parent_thread_id,child_thread_id,title,role,member_id,isolation,status,summary,created_at,settled_at)
      VALUES(?,?,?,?,?,?,'shared','completed','历史已分叉，尚未启动执行',?,?)`).run('dlg_'+randomUUID(),parentId,childId,child.title,'general',child.activeOwnerMemberId,new Date().toISOString(),new Date().toISOString());
    this.changed(parentId);
  }
  send(parentId: string, targetId: string, body: unknown, key: unknown) {
    if(typeof body!=='string'||!body.trim()||body.length>128000)throw fail('请输入有效消息',400);
    if(!this.threads.getThread(targetId))throw fail('目标对话不存在',404);
    if(typeof key==='string'){const previous=this.db.sqlite.prepare('SELECT id FROM v2_thread_queue WHERE thread_id=? AND client_request_id=?').get(targetId,key);if(previous)return {threadId:targetId,queueId:String(previous.id)};}
    const owned=this.db.sqlite.prepare('SELECT * FROM v2_delegations WHERE parent_thread_id=? AND child_thread_id=?').get(parentId,targetId);
    if(owned&&!['working','waiting_for_children'].includes(String(owned.status))){
      if(this.rows('parent_thread_id=? AND '+activeSql,parentId).length>=this.limit())throw fail('运行中的子任务已达到上限');
      this.db.sqlite.prepare("UPDATE v2_delegations SET status='working',summary=NULL,output_json=NULL,settled_at=NULL,notified_at=NULL WHERE id=?").run(String(owned.id));
    }
    const queueId=this.threads.queue.enqueue(targetId,{body,clientRequestId:typeof key==='string'?key:undefined});this.changed(parentId);return {threadId:targetId,queueId};
  }
  private running(id: string) { return !this.closed&&Boolean(this.db.sqlite.prepare("SELECT 1 FROM v2_delegations WHERE id=? AND status IN ('working','waiting_for_children')").get(id)); }
  submit(childThreadId: string, output: unknown) {
    const row=this.db.sqlite.prepare("SELECT * FROM v2_delegations WHERE child_thread_id=? AND status='working'").get(childThreadId);
    if(!row)throw fail('当前对话没有运行中的子任务');
    const json=JSON.stringify(output);if(json===undefined||Buffer.byteLength(json)>65536)throw fail('结构化结果不能超过 64 KiB',400);
    if(row.output_schema_json){const validate=ajv.compile(JSON.parse(String(row.output_schema_json)));if(!validate(output))return {ok:false,errors:validate.errors?.slice(0,10)};}
    this.db.sqlite.prepare('UPDATE v2_delegations SET output_json=? WHERE id=?').run(json,String(row.id));return {ok:true};
  }
  private finishChild(message: ThreadMessageRecord) {
    const row=this.db.sqlite.prepare("SELECT * FROM v2_delegations WHERE child_thread_id=? AND status IN ('working','waiting_for_children')").get(message.threadId);if(!row)return;
    if(message.turnStatus==='completed'&&row.output_schema_json&&!row.output_json){this.settle(String(row.id),'failed','子任务结束，但未提交符合约定格式的结构化结果');return;}
    this.settle(String(row.id),message.turnStatus==='completed'?'completed':message.turnStatus==='canceled'?'canceled':'failed',message.body.slice(0,12000));
  }
  private settle(id: string, status: string, summary: string) {
    const result=this.db.sqlite.prepare("UPDATE v2_delegations SET status=?,summary=?,settled_at=? WHERE id=? AND status IN ('working','waiting_for_children')")
      .run(status,summary,new Date().toISOString(),id);if(!result.changes)return;
    const row=this.db.sqlite.prepare('SELECT * FROM v2_delegations WHERE id=?').get(id)!;const parentId=String(row.parent_thread_id);
    if(status!=='canceled')this.deliver(row);
    this.changed(parentId);
  }
  private deliver(row:Record<string,unknown>){
    if(this.closed||row.notified_at)return;
    const id=String(row.id),parentId=String(row.parent_thread_id);
    const report={taskId:id,title:row.title,status:row.status,childThreadId:row.child_thread_id,branch:row.branch_name,worktreePath:row.worktree_path,
      summary:String(row.summary??'').slice(0,12000),output:row.output_json?JSON.parse(String(row.output_json)):undefined};
    try{this.threads.queue.enqueue(parentId,{body:'子任务已返回。请核对结果后继续整合；工作树代码需要你审查并合入。\n'+JSON.stringify(report),clientRequestId:'delegation-result:'+id});
      this.db.sqlite.prepare('UPDATE v2_delegations SET notified_at=? WHERE id=?').run(new Date().toISOString(),id);
    }catch{/* Retry after restart, parent restoration or the next settled turn. */}
  }
  cancel(parentId: string, taskId: unknown) {
    const task=this.status(parentId,taskId);if(!['working','waiting_for_children'].includes(String(task.status)))return task;
    this.db.sqlite.prepare("UPDATE v2_delegations SET status='canceled',stop_pending=1,settled_at=? WHERE id=?").run(new Date().toISOString(),String(taskId));
    this.onCancelChild?.(String(task.childThreadId));
    // abortActiveTurn performs local cancellation synchronously before awaiting the driver.
    // Start every stop now; do not serialize native acknowledgements in the HTTP response.
    void this.threads.abortActiveTurn(String(task.childThreadId)).then(result=>{
      if(this.closed)return;
      if(result.nativeStopped!==false)this.db.sqlite.prepare('UPDATE v2_delegations SET stop_pending=0 WHERE id=?').run(String(taskId));
      else this.db.sqlite.prepare('UPDATE v2_delegations SET summary=? WHERE id=?').run('执行端尚未确认停止，并发名额暂不释放',String(taskId));
      this.changed(parentId);
    }).catch(()=>{if(!this.closed)this.changed(parentId);});
    this.changed(parentId);return this.status(parentId,taskId);
  }
  cancelAll(parentId: string) {const tasks=this.list(parentId).filter(task=>['working','waiting_for_children'].includes(String(task.status)));for(const task of tasks)this.cancel(parentId,task.taskId);return {stopRequested:tasks.length,tasks:this.list(parentId)};}
  private changed(parentId: string) {if(!this.closed)this.threads.emit({type:'thread.delegations_updated',threadId:parentId,payload:{tasks:this.list(parentId)}});}
  close() {this.closed=true;this.unsubscribe();}
}
