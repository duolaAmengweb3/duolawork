import {isReadOnlyDynamicTool,THREAD_ORCHESTRATION_NAMES} from '../thread-tools.js';
import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolveLocalProxyEnv} from './codex-driver.js';
import {stopProcessGroup} from './process-stop.js';
import {isPathInWorkspace} from '../workspace-policy.js';
import {redactSecrets,sanitizeToolSummary,progressOnOutput,emptyUnobservableUsage,
 type TurnDispatchInput,type TurnStreamEvent,type SteerResult} from './types.js';
import type {ProviderUsageMetrics} from '../../shared/types.js';

const readTools=new Set(['Read','Glob','Grep','WebFetch','WebSearch']);
const fileTools=new Set(['Write','Edit','MultiEdit','NotebookEdit']);
export function parseClaudeUsage(raw:any,numTurns:number|null):ProviderUsageMetrics{
 if(!raw||typeof raw!=='object')return emptyUnobservableUsage();
 const input=typeof raw.input_tokens==='number'?raw.input_tokens:null;
 const output=typeof raw.output_tokens==='number'?raw.output_tokens:null;
 if(input===null&&output===null)return emptyUnobservableUsage();
 const read=typeof raw.cache_read_input_tokens==='number'?raw.cache_read_input_tokens:0;
 const create=typeof raw.cache_creation_input_tokens==='number'?raw.cache_creation_input_tokens:0;
 return{observable:true,modelRequests:numTurns??1,inputTokens:(input??0)+read+create,cachedInputTokens:read,
  uncachedInputTokens:(input??0)+create,outputTokens:output??0,totalTokens:(input??0)+read+create+(output??0)};
}
type Outcome={text:string;nativeSessionId:string;providerUsage:ProviderUsageMetrics};
type Active={input:TurnDispatchInput;onEvent?:(event:TurnStreamEvent)=>void;progress:()=>void;resolve:(value:Outcome)=>void;reject:(error:Error)=>void;
 timer:NodeJS.Timeout;streamed:string;assistant:string;result:string;sessionId:string;remaining:number;usage:ProviderUsageMetrics;
 tools:Map<string,string>;thinking?:number;needsBreak?:boolean; canceled:Set<string>;permissionDenied:boolean};

export class ClaudeStreamClient {
 readonly child:ChildProcessWithoutNullStreams;
 readonly ready:Promise<void>;
 private readonly controls=new Map<string,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
 private readonly acknowledgments=new Map<string,{resolve:(mode:SteerResult)=>void;timer:NodeJS.Timeout}>();
 private readonly sessionGrants=new Set<string>();
 private active?:Active;
 private leased=false;
 private closed=false;
 private stderr='';
 private mcpFile?:string;
 private idle?:NodeJS.Timeout;
 private stopping?:Promise<boolean>;
 public onIdle?:()=>void;
 get isClosed(){return this.closed;}
 get isRunning(){return Boolean(this.active)||this.leased;}
 constructor(binary:string,input:TurnDispatchInput,sessionId:string,useResume:boolean){
  const readOnly=input.readOnly||input.permissionMode==='read_only';
  const mcpServers=readOnly?input.mcpServers?.filter(server=>server.name==='duolawork-space'):input.mcpServers;
  const mode=readOnly?'plan':input.workspaceOnly||input.permissionMode==='auto_accept_edits'?'acceptEdits':input.permissionMode==='approval_required'?'manual':'bypassPermissions';
  if(mcpServers?.length&&(!readOnly||input.dynamicTools?.some(tool=>isReadOnlyDynamicTool(tool.name)))){
   this.mcpFile=path.join(os.tmpdir(),'dw-claude-mcp-'+randomUUID()+'.json');
   fs.writeFileSync(this.mcpFile,JSON.stringify({mcpServers:Object.fromEntries(mcpServers.map(server=>[server.name,{type:'http',url:server.url,headers:server.headers}]))}),{mode:0o600});
  }
  const args=['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--include-partial-messages',
   '--replay-user-messages','--permission-prompts','host','--forward-subagent-text','--permission-mode',mode,
   '--disallowedTools','mcp__duolabase__vault_reveal',
   ...(readOnly?['--tools','Read,Glob,Grep,WebFetch,WebSearch','--strict-mcp-config','--restricted','--settings','{"disableAllHooks":true}']:
     input.workspaceOnly?['--tools','Read,Glob,Grep,Edit,Write,MultiEdit','--strict-mcp-config']:[]),
   ...(this.mcpFile?['--mcp-config',this.mcpFile]:[]),
   ...(input.member.inference?['--model',input.member.inference.model]:[]),
   ...(input.member.inference?.effort?['--effort',input.member.inference.effort]:[]),
   ...(typeof input.bridgeMeta?.claudeForkFromSession==='string'
     ? ['--resume',input.bridgeMeta.claudeForkFromSession,'--fork-session','--session-id',sessionId]
     : useResume?['--resume',sessionId]:['--session-id',sessionId])];
  const env=resolveLocalProxyEnv();delete env.ELECTRON_RUN_AS_NODE;
  this.child=spawn(binary,args,{cwd:input.cwd,env,stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'});
  const lines=createInterface({input:this.child.stdout});
  lines.on('line',line=>{try{this.frame(JSON.parse(line));}catch{/* Non-protocol output cannot grant permission. */}});
  this.child.stderr.on('data',data=>{this.stderr=redactSecrets(this.stderr+String(data),4000).slice(-2000);});
  this.child.stdin.on('error',error=>this.fail(error));
  this.child.on('error',error=>this.fail(error));
  this.child.on('exit',(code,signal)=>{
   this.fail(new Error('Claude 进程退出 ('+(signal||code)+')'+(this.stderr?': '+this.stderr:'')));
   lines.close();if(this.mcpFile)fs.rmSync(this.mcpFile,{force:true});
  });
  this.ready=this.control({subtype:'initialize'}).then(()=>{});
 }
 private send(frame:object){if(this.closed||this.child.stdin.destroyed)throw new Error('Claude 连接已关闭');this.child.stdin.write(JSON.stringify(frame)+'\n');}
 private control(request:object,timeout=20000){
  const id=randomUUID();return new Promise<any>((resolve,reject)=>{
   const timer=setTimeout(()=>{this.controls.delete(id);reject(new Error('Claude 控制请求超时'));},timeout).unref();
   this.controls.set(id,{resolve,reject,timer});
   try{this.send({type:'control_request',request_id:id,request});}catch(error){clearTimeout(timer);this.controls.delete(id);reject(error);}
  });
 }
 private frame(frame:any){
  if(frame.type==='control_response'){
   const entry=this.controls.get(frame.response?.request_id);if(!entry)return;
   clearTimeout(entry.timer);this.controls.delete(frame.response.request_id);
   if(frame.response.subtype==='error')entry.reject(new Error(redactSecrets(frame.response.error)));else entry.resolve(frame.response.response);return;
  }
  if(frame.type==='control_request'){void this.permission(frame).catch(()=>{});return;}
  const active=this.active;
  if(frame.type==='control_cancel_request'){if(active){active.canceled.add(frame.request_id);active.input.cancelApprovals?.();}return;}
  if(frame.type==='user'&&frame.uuid){const ack=this.acknowledgments.get(frame.uuid);if(ack){clearTimeout(ack.timer);this.acknowledgments.delete(frame.uuid);ack.resolve('steered');}}
  if(!active)return;
  const emit=active.onEvent;
  if(frame.type==='stream_event'){
   const event=frame.event;
   if(event?.type==='content_block_delta'&&(event.delta?.type==='thinking_delta'||event.delta?.type==='input_json_delta'))active.progress();
   if(event?.type==='content_block_start'&&event.content_block?.type==='thinking'){active.thinking=event.index;emit?.({kind:'activity',phase:'thinking'});}
   else if(event?.type==='content_block_stop'&&event.index===active.thinking){active.thinking=undefined;emit?.({kind:'activity',phase:'processing'});}
   else if(event?.type==='content_block_start'&&event.content_block?.type==='tool_use'){
    if(active.streamed.trim())active.needsBreak=true;
    const item=event.content_block;active.tools.set(item.id,item.name);emit?.({kind:'tool',toolId:item.id,toolName:item.name,toolStatus:'running'});
   }else if(event?.type==='content_block_delta'&&event.delta?.type==='text_delta'){
    let chunk=String(event.delta.text||'');
    if(active.needsBreak&&chunk){
     active.needsBreak=false;
     const tail=active.streamed.endsWith('\n\n')?2:active.streamed.endsWith('\n')?1:0;
     const head=/^(?:\r?\n){2}/.test(chunk)?2:/^\r?\n/.test(chunk)?1:0;
     const add=Math.max(0,2-tail-head);
     if(add)chunk='\n'.repeat(add)+chunk;
    }
    active.streamed+=chunk;if(chunk)emit?.({kind:'delta',text:chunk});
   }return;
  }
  if(frame.type==='user'&&Array.isArray(frame.message?.content)){
   for(const block of frame.message.content)if(block.type==='tool_result'&&active.tools.has(block.tool_use_id)){
    const name=active.tools.get(block.tool_use_id)!;active.tools.delete(block.tool_use_id);
    emit?.({kind:'tool',toolId:block.tool_use_id,toolName:name,toolStatus:block.is_error?'error':'done'});
   }return;
  }
  if(frame.type==='assistant'&&Array.isArray(frame.message?.content)){
   const text:string[]=[];
   for(const block of frame.message.content){
    if(block.type==='text')text.push(block.text);
    if(block.type==='tool_use'){
     active.tools.set(block.id,block.name);const input=block.input??{};
     const summary=input.command!==undefined?sanitizeToolSummary('command',input.command):
      input.file_path!==undefined||input.path!==undefined?sanitizeToolSummary('file',input.file_path??input.path):sanitizeToolSummary('search',input.pattern??input.query);
     emit?.({kind:'tool',toolId:block.id,toolName:block.name,toolSummary:summary,toolStatus:'running'});
    }
   }
   if(text.length)active.assistant=text.join('');return;
  }
  if(frame.type==='result'){
   active.sessionId=frame.session_id||active.sessionId;
   if(frame.is_error){this.finish(undefined,new Error(redactSecrets(frame.errors?.join('\n')||frame.result||'Claude 执行失败')));return;}
   active.result=typeof frame.result==='string'?frame.result:active.result;
   const usage=parseClaudeUsage(frame.usage,frame.num_turns??null);
   if(usage.observable){
    if(!active.usage.observable)active.usage=usage;
    else for(const key of ['modelRequests','inputTokens','cachedInputTokens','uncachedInputTokens','outputTokens','totalTokens'] as const)
      active.usage[key]=(active.usage[key]??0)+(usage[key]??0);
   }
   if(--active.remaining>0){active.streamed='';active.assistant='';active.result='';active.needsBreak=false;emit?.({kind:'activity',phase:'processing'});return;}
   const text=(active.result||active.streamed||active.assistant).trim();
   if(active.permissionDenied&&!text){this.finish(undefined,new Error('操作未获批准，Claude 本轮已停止'));return;}
   this.finish({text,nativeSessionId:active.sessionId,providerUsage:active.usage});
  }
 }
 // Same control envelope as the official Claude Agent SDK. No permission updates
 // are written to project or user settings; session allowances live only in RAM.
 private async permission(frame:any){
  const active=this.active;const request=frame.request??{};let response:any={behavior:'deny',message:'当前回合不可执行此操作',interrupt:true};
  if(request.subtype!=='can_use_tool'){
   try{this.send({type:'control_response',response:{subtype:'error',request_id:frame.request_id,error:'Unsupported control request'}});}catch{}return;
  }
  if(active){
   const input=active.input,tool=String(request.tool_name),args=request.input??{};
   const file=args.file_path??args.notebook_path??args.path;
   const inside=isPathInWorkspace(input.cwd,file??input.cwd);
   const forwarded=/^mcp__duolawork[-_]space__((?:preview_|device_)\w+)$/.exec(tool)?.[1];
   const threadTool=/^mcp__duolawork[-_]space__(\w+)$/.exec(tool)?.[1];
   const hostControlled=Boolean((forwarded||threadTool&&THREAD_ORCHESTRATION_NAMES.has(threadTool))&&input.dynamicTools?.some(definition=>definition.name===(forwarded||threadTool)));
   const reading=readTools.has(tool)&&(!['Read','Glob','Grep'].includes(tool)||inside)||
    Boolean(input.dynamicTools?.some(definition=>isReadOnlyDynamicTool(definition.name)&&new RegExp('^mcp__duolawork[-_]space__'+definition.name+'$').test(tool)));
   const editing=fileTools.has(tool)&&isPathInWorkspace(input.cwd,file);
   const scope=createHash('sha256').update(JSON.stringify([tool,file??args])).digest('hex');
   let choice:string|null|undefined;
   if(input.readOnly||input.permissionMode==='read_only')choice=reading?'allow_once':null;
   else if(hostControlled)choice='allow_once';
   else if(input.workspaceOnly)choice=reading||editing?'allow_once':null;
   else if(input.permissionMode==='auto_accept_edits'&&(reading||editing))choice='allow_once';
   else if(!input.permissionMode||input.permissionMode==='full_access'||this.sessionGrants.has(scope))choice='allow_once';
   else choice=await input.onApproval?.({kind:fileTools.has(tool)?'file_change':['Bash','PowerShell','REPL'].includes(tool)?'command':'permission',
    title:fileTools.has(tool)?'修改文件':tool==='Bash'?'执行命令':'请求工具权限',summary:tool,
    detail:redactSecrets(JSON.stringify(args),8000),options:[{id:'deny',label:'拒绝',allow:false},
     {id:'allow_once',label:'允许这一次',allow:true},{id:'allow_session',label:'本次对话相同操作都允许',allow:true}]});
   if(this.active===active&&!active.canceled.has(frame.request_id)&&['allow_once','allow_session'].includes(String(choice))){
    if(choice==='allow_session')this.sessionGrants.add(scope);
    response={behavior:'allow',updatedInput:args};
   }else active.permissionDenied=true;
  }
  if(!this.closed&&!active?.canceled.has(frame.request_id))try{
   this.send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response}});
  }catch{}
 }
 async run(input:TurnDispatchInput,onEvent?:(event:TurnStreamEvent)=>void){
  if(this.leased||this.active)throw new Error('Claude 会话正在执行');
  this.leased=true;clearTimeout(this.idle);
  try{await this.ready;}catch(error){this.leased=false;throw error;}
  return new Promise<Outcome>((resolve,reject)=>{
   const timer=setTimeout(()=>{void this.stop('Claude 等待回复超时');},input.timeoutMs??600000).unref();
   this.active={input,onEvent,progress:progressOnOutput(onEvent),resolve,reject,timer,streamed:'',assistant:'',result:'',
    sessionId:input.nativeSessionId,remaining:1,usage:emptyUnobservableUsage(),tools:new Map(),needsBreak:false,canceled:new Set(),permissionDenied:false};
   const content:any[]=[{type:'text',text:input.prompt},...(input.images??[]).map(image=>({type:'image',source:{type:'base64',media_type:image.mimeType,data:image.dataBase64}}))];
   try{this.send({type:'user',uuid:randomUUID(),session_id:input.nativeSessionId,parent_tool_use_id:null,message:{role:'user',content}});}
   catch(error){this.finish(undefined,error as Error);}
  });
 }
 async steer(text:string,clientMessageId:string):Promise<SteerResult>{
  if(!this.active||this.closed)return'stop_and_send';
  const active=this.active;const uuid=randomUUID();active.remaining++;
  return new Promise<SteerResult>(resolve=>{
   const timer=setTimeout(()=>{this.acknowledgments.delete(uuid);resolve('stop_unconfirmed');},3000).unref();
   this.acknowledgments.set(uuid,{resolve,timer});
   try{this.send({type:'user',uuid,session_id:active.sessionId,parent_tool_use_id:null,message:{role:'user',content:[{type:'text',text}]}});}
   catch{clearTimeout(timer);this.acknowledgments.delete(uuid);active.remaining--;resolve('stop_unconfirmed');}
  });
 }
 private finish(value?:Outcome,error?:Error){
  const active=this.active;if(!active)return;
  clearTimeout(active.timer);this.active=undefined;
  this.leased=false;
  if(error)active.reject(error);else active.resolve(value!);
  if(!this.closed){this.idle=setTimeout(()=>{this.onIdle?.();void this.stop();},90000).unref();}
 }
 private fail(error:Error){
  if(this.closed)return;this.closed=true;clearTimeout(this.idle);
  this.active?.input.cancelApprovals?.();
  for(const entry of this.controls.values()){clearTimeout(entry.timer);entry.reject(error);}this.controls.clear();
  for(const ack of this.acknowledgments.values()){clearTimeout(ack.timer);ack.resolve('stop_unconfirmed');}this.acknowledgments.clear();
  this.finish(undefined,error);
 }
 stop(reason='Claude 会话已结束'){
  if(this.stopping)return this.stopping;
  this.fail(new Error(reason));
  return this.stopping=stopProcessGroup(this.child).finally(()=>{if(this.mcpFile)fs.rmSync(this.mcpFile,{force:true});});
 }
}
