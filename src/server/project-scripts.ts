import {spawn,type ChildProcess} from 'node:child_process';
import type {DuolaWorkDatabase} from './db.js';
import type {ThreadEngine} from './threads.js';
import type {ThreadRecord} from '../shared/types.js';
import {getProject} from './projects.js';
import {resolveLocalProxyEnv} from './drivers/codex-driver.js';
import {redactSecrets} from './drivers/types.js';
import {stopProcessGroup} from './drivers/process-stop.js';

export class ProjectScripts {
 private closed=false;
 private readonly running=new Map<string,{child:ChildProcess;threadId:string;scriptId:string}>();
 constructor(private readonly db:DuolaWorkDatabase,private readonly threads:ThreadEngine){}
 run(thread:ThreadRecord,event:'create'|'settle'){
  if(this.closed||!thread.workspacePath||thread.workspaceNodeId)return;
  const project=getProject(this.db,thread.projectId);if(!project)return;
  if(event==='settle')for(const [id,entry]of this.running)if(entry.threadId===thread.id&&project.scripts.find(script=>script.id===entry.scriptId)?.stopOnSettle){
   void stopProcessGroup(entry.child);this.running.delete(id);
  }
  for(const script of project.scripts.filter(script=>event==='create'?script.runOnWorktreeCreate:script.runOnSettle)){
   const key=thread.id+':'+script.id;if(this.running.has(key))continue;
   const env=resolveLocalProxyEnv();delete env.ELECTRON_RUN_AS_NODE;
   const child=spawn(process.platform==='win32'?(process.env.ComSpec||'cmd.exe'):'/bin/sh',
    process.platform==='win32'?['/d','/s','/c',script.command]:['-lc',script.command],
    {cwd:thread.workspacePath,env,stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32'});
   this.running.set(key,{child,threadId:thread.id,scriptId:script.id});
   const publish=(text:string)=>{if(!this.closed)this.threads.emit({type:'project.script_output',threadId:thread.id,
    payload:{scriptId:script.id,name:script.name,text:redactSecrets(text,16000)}});};
   child.stdout?.on('data',data=>publish(String(data)));child.stderr?.on('data',data=>publish(String(data)));
   child.on('error',error=>publish(error.message));
   child.once('close',code=>{this.running.delete(key);publish(`\n${script.name} 已结束 (${code??'停止'})`);});
  }
 }
 async close(){this.closed=true;await Promise.allSettled([...this.running.values()].map(({child})=>stopProcessGroup(child)));this.running.clear();}
}
