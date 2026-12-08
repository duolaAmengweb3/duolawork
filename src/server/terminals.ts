import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {randomUUID,randomBytes} from 'node:crypto';
import type http from 'node:http';
import {WebSocketServer,WebSocket} from 'ws';
import type {IPty} from 'node-pty';
import type {ThreadEngine} from './threads.js';
import type {DuolaWorkDatabase} from './db.js';
import type {CloudAuthManager} from './auth.js';
import {getProject} from './projects.js';
import {isPathInWorkspace} from './workspace-policy.js';
import {resolveLocalProxyEnv} from './drivers/codex-driver.js';
import {redactSecrets} from './drivers/types.js';

const limit=64*1024;
const error=(statusCode:number,message:string)=>Object.assign(new Error(message),{statusCode});
type TerminalEntry={id:string;threadId:string|null;projectId:string|null;cwd:string;name:string;scriptId:string|null;pty:IPty;
 output:Buffer;sequence:number;ports:Set<number>;clients:Set<WebSocket>;createdAt:string;exitCode:number|null;exited:boolean};
export class Terminals{
 private entries=new Map<string,TerminalEntry>();private closed=false;private creating=0;
 private tickets=new Map<string,{id:string;expires:number;authorized:()=>boolean}>();
 private checks=new WeakMap<WebSocket,()=>boolean>();
 private readonly ws=new WebSocketServer({noServer:true,maxPayload:20*1024});
 constructor(private readonly db:DuolaWorkDatabase,private readonly threads:ThreadEngine,private readonly auth:CloudAuthManager){}
 get activeCount(){return [...this.entries.values()].filter(entry=>!entry.exited).length;}
 private require(id:string){const entry=this.entries.get(id);if(!entry)throw error(404,'终端不存在或后台已重启，请新建终端');return entry;}
 private view(entry:TerminalEntry){return{id:entry.id,threadId:entry.threadId,projectId:entry.projectId,cwd:entry.cwd,name:entry.name,
  scriptId:entry.scriptId,ports:[...entry.ports],createdAt:entry.createdAt,exited:entry.exited,exitCode:entry.exitCode,sequence:entry.sequence};}
 list(threadId?:string,projectId?:string){return [...this.entries.values()].filter(entry=>(!threadId||entry.threadId===threadId)&&(!projectId||entry.projectId===projectId)).map(entry=>this.view(entry));}
 output(id:string,since?:number){const entry=this.require(id);const start=entry.sequence-entry.output.length;
  const offset=Number.isFinite(since)&&since!>=start&&since!<=entry.sequence?since!-start:0;
  return{data:entry.output.subarray(offset).toString('utf8'),sequence:entry.sequence,reset:!Number.isFinite(since)||since!<start,exited:entry.exited,exitCode:entry.exitCode,ports:[...entry.ports]};}
 async create(input:Record<string,unknown>){
  if(this.closed)throw error(503,'后台正在退出');if(this.activeCount+this.creating>=12)throw error(409,'最多同时运行 12 个终端，请先关闭一个');
  this.creating++;try{
  const thread=typeof input.threadId==='string'?this.threads.executionThread(input.threadId):null;
  if(input.threadId&&!thread)throw error(404,'对话不存在');if(thread?.workspaceNodeId)throw error(409,'请在工作区所在电脑使用终端');
  const project=getProject(this.db,typeof input.projectId==='string'?input.projectId:thread?.projectId??'default');
  const requested=typeof input.cwd==='string'?input.cwd:thread?.workspacePath??project?.workspaceRoot;
  if(!requested||!path.isAbsolute(requested)||requested.includes('\0'))throw error(400,'请选择工作目录');
  const cwd=await fs.realpath(requested).catch(()=>{throw error(400,'工作目录不存在');});
  if(!(await fs.stat(cwd)).isDirectory()||['/','/etc','/private/etc','/bin','/sbin','/usr','/System','/Library','/dev','/proc'].some(root=>cwd===root||root!=='/'&&cwd.startsWith(root+'/')))
   throw error(403,'请选择项目目录，不能在系统目录启动终端');
  const scope=thread?.workspacePath??project?.workspaceRoot;if(scope&&!isPathInWorkspace(scope,cwd))throw error(403,'终端目录必须位于所选项目工作区内');
  const script=typeof input.scriptId==='string'?project?.scripts.find(script=>script.id===input.scriptId):null;
  if(input.scriptId&&!script)throw error(400,'项目脚本不存在');
  const command=script?.command??input.command;
  if(command!==undefined&&(typeof command!=='string'||command.length>16*1024||command.includes('\0')))throw error(400,'无效的终端命令');
  const env=resolveLocalProxyEnv();delete env.ELECTRON_RUN_AS_NODE;
  let shell=process.platform==='win32'?(process.env.ComSpec??'cmd.exe'):(process.env.SHELL??'/bin/zsh');
  if(!path.isAbsolute(shell))shell=process.platform==='win32'?'C:\\Windows\\System32\\cmd.exe':'/bin/sh';
  const args=command?(process.platform==='win32'?['/d','/s','/c',command]:['-lc',command]):process.platform==='win32'?[]:['-l'];
  if(process.platform==='darwin'){
   const directory=path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
   for(const name of ['build/Release','build/Debug','prebuilds/darwin-'+process.arch]){
    const helper=path.join(directory,name,'spawn-helper');
    const stat=await fs.stat(helper).catch(()=>null);if(stat&&!(stat.mode&0o111))await fs.chmod(helper,0o755);
   }
  }
  const {spawn}=await import('node-pty');
  if(this.closed)throw error(503,'后台正在退出');
  const pty=spawn(shell,args,{cwd,env:env as Record<string,string>,cols:100,rows:30,name:'xterm-256color'});
  const entry:TerminalEntry={id:'term_'+randomUUID(),threadId:thread?.id??null,projectId:project?.id??null,cwd,name:script?.name??path.basename(cwd),
   scriptId:script?.id??null,pty,output:Buffer.alloc(0),sequence:0,ports:new Set(),clients:new Set(),createdAt:new Date().toISOString(),exitCode:null,exited:false};
  this.entries.set(entry.id,entry);
  pty.onData(data=>{
   const bytes=Buffer.from(data);entry.sequence+=bytes.length;entry.output=Buffer.concat([entry.output,bytes]).subarray(-limit);
   for(const match of entry.output.toString('utf8').matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost):([0-9]{1,5})(?:\b|\/)/g)){const port=Number(match[1]);if(port>0&&port<=65535)entry.ports.add(port);}
   for(const client of entry.clients)this.send(client,{type:'output',data,sequence:entry.sequence,ports:[...entry.ports]});
  });
  pty.onExit(({exitCode})=>{entry.exited=true;entry.exitCode=exitCode;
   for(const client of entry.clients)this.send(client,{type:'exit',exitCode,sequence:entry.sequence});
   if(!this.closed)this.threads.emit({type:'terminal.updated',threadId:entry.threadId??undefined,payload:this.view(entry)});
  });
  while(this.entries.size>32){const stale=[...this.entries.values()].find(item=>item.exited&&item.id!==entry.id);if(!stale)break;this.entries.delete(stale.id);}
  this.threads.emit({type:'terminal.updated',threadId:entry.threadId??undefined,payload:this.view(entry)});return this.view(entry);
  }finally{this.creating--;}
 }
 input(id:string,data:unknown){const entry=this.require(id);if(entry.exited)throw error(409,'终端已退出，请新建终端');if(typeof data!=='string'||data.length>16*1024)throw error(400,'输入过长');entry.pty.write(data);return{ok:true};}
 resize(id:string,cols:unknown,rows:unknown){const entry=this.require(id);if(entry.exited)return{ok:true};const c=Number(cols),r=Number(rows);if(!Number.isInteger(c)||!Number.isInteger(r)||c<2||c>500||r<1||r>300)throw error(400,'无效的终端尺寸');entry.pty.resize(c,r);return{ok:true};}
 async stop(id:string){const entry=this.require(id);if(!entry.exited){try{if(process.platform!=='win32')process.kill(-entry.pty.pid,'SIGHUP');entry.pty.kill('SIGHUP');}catch{}}
  const until=Date.now()+1500;while(!entry.exited&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,30));
  if(!entry.exited)try{if(process.platform!=='win32')process.kill(-entry.pty.pid,'SIGKILL');entry.pty.kill('SIGKILL');}catch{}
  for(const client of entry.clients)client.close(1000,'Terminal closed');this.entries.delete(id);return{ok:true};}
 stopOnSettle(threadId:string){const thread=this.threads.executionThread(threadId);const project=thread&&getProject(this.db,thread.projectId);
  for(const entry of this.entries.values())if(entry.threadId===threadId&&project?.scripts.find(script=>script.id===entry.scriptId)?.stopOnSettle)void this.stop(entry.id);}
 issueTicket(id:string,req:http.IncomingMessage,forceAuth=false){this.require(id);const auth=this.auth.checkRequest(req,forceAuth);if(!auth.authenticated)throw error(401,'请重新登录');
  const ticket=randomBytes(32).toString('base64url');for(const[key,value]of this.tickets)if(value.expires<Date.now())this.tickets.delete(key);
  this.tickets.set(ticket,{id,expires:Date.now()+15_000,authorized:()=>this.auth.checkRequest(req,forceAuth).authenticated});return{ticket};}
 attach(server:http.Server){server.on('upgrade',(req,socket,head)=>{
  const url=new URL(req.url??'/','http://localhost');const match=url.pathname.match(/^\/api\/v2\/terminals\/([^/]+)\/ws$/);if(!match)return;
  try{if(!req.headers.origin||!this.auth.allowsMobileOrigin(req.headers.origin))this.auth.assertCsrfOrigin(req);const id=decodeURIComponent(match[1]);const key=url.searchParams.get('ticket')??'';const ticket=this.tickets.get(key);this.tickets.delete(key);
   if(!ticket||ticket.id!==id||ticket.expires<Date.now()||!ticket.authorized())throw error(401,'连接已过期');
   const entry=this.require(id);this.ws.handleUpgrade(req,socket,head,client=>{
    entry.clients.add(client);this.checks.set(client,ticket.authorized);this.send(client,{type:'snapshot',...this.output(id)});
    const timer=setInterval(()=>{if(!ticket.authorized())client.close(1008,'Session revoked');else if(client.readyState===WebSocket.OPEN)client.ping();},10_000).unref();
    client.on('close',()=>{clearInterval(timer);entry.clients.delete(client);});client.on('error',()=>client.close());
    client.on('message',raw=>{try{if(!ticket.authorized())return client.close(1008,'Session revoked');const data=JSON.parse(raw.toString());
     if(data.type==='input')this.input(id,data.data);else if(data.type==='resize')this.resize(id,data.cols,data.rows);
    }catch(error){this.send(client,{type:'error',message:redactSecrets((error as Error).message)});}});
   });
  }catch{socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');}
 });}
 private send(client:WebSocket,data:unknown){if(this.checks.has(client)&&!this.checks.get(client)!()){client.close(1008,'Session revoked');return;}if(client.readyState===WebSocket.OPEN){if(client.bufferedAmount>1024*1024){client.close(1013,'Reconnect to replay');return;}client.send(JSON.stringify(data));}}
 async close(){this.closed=true;await Promise.allSettled([...this.entries.keys()].map(id=>this.stop(id)));this.tickets.clear();this.ws.close();}
}
