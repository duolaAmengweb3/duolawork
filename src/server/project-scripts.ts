import type {DuolaWorkDatabase} from './db.js';import type {ThreadEngine} from './threads.js';import type {Terminals} from './terminals.js';import type {ThreadRecord} from '../shared/types.js';import {getProject} from './projects.js';import {redactSecrets} from './drivers/types.js';
export class ProjectScripts{
 private closed=false;private pending=new Set<string>();
 constructor(private readonly db:DuolaWorkDatabase,private readonly threads:ThreadEngine,private readonly terminals:Terminals){}
 run(thread:ThreadRecord,event:'create'|'settle'){
  if(this.closed||!thread.workspacePath||thread.workspaceNodeId)return;const project=getProject(this.db,thread.projectId);if(!project)return;
  if(event==='settle')this.terminals.stopOnSettle(thread.id);
  for(const script of project.scripts.filter(script=>event==='create'?script.runOnWorktreeCreate:script.runOnSettle)){
   const key=thread.id+':'+script.id;if(this.pending.has(key)||this.terminals.list(thread.id).some(item=>item.scriptId===script.id&&!item.exited))continue;
   this.pending.add(key);void this.terminals.create({threadId:thread.id,scriptId:script.id}).then(terminal=>{
    if(this.closed)return this.terminals.stop(terminal.id);
    this.threads.emit({type:'project.script_started',threadId:thread.id,payload:{terminalId:terminal.id,scriptId:script.id,name:script.name}});
   }).catch(error=>{if(!this.closed)this.threads.emit({type:'project.script_error',threadId:thread.id,payload:{scriptId:script.id,message:redactSecrets(error.message)}});}).finally(()=>this.pending.delete(key));
  }
 }
 async close(){this.closed=true;}
}
