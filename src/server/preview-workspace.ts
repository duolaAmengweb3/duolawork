import {randomUUID} from 'node:crypto';import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import type {PermissionMode,TurnApprovalRequest} from '../shared/types.js';import {normalizePreviewUrl,previewIsLoopback,shareablePreviewUrl} from '../shared/preview-protocol.js';import type {DuolaWorkDatabase} from './db.js';import type {DynamicToolDefinition} from './drivers/types.js';import {isPathInWorkspace} from './workspace-policy.js';
export {normalizePreviewUrl,previewIsLoopback,shareablePreviewUrl};
export type PreviewNative=(threadId:string,operation:string,args:Record<string,unknown>)=>Promise<Record<string,unknown>>;
const str={type:'string'},num={type:'number'},bool={type:'boolean'},tab={tabId:str};
const definitions:[string,string,Record<string,unknown>,string[]?][]=[
 ['status','查看当前预览状态、标签页和隔离登录配置。',{...tab}],
 ['open','在独立标签页打开 HTTPS 或本机回环地址。可选择隔离登录配置。',{...tab,url:str,profileId:str},['url']],
 ['navigate','在预览标签页导航到 HTTPS 或本机回环地址。',{...tab,url:str},['url']],
 ['resize','设置手机、平板、桌面或自定义预览尺寸。',{...tab,preset:{type:'string',enum:['fill','desktop','mobile','tablet','iphone-se','iphone-16','pixel-9','ipad-pro','freeform']},width:num,height:num,orientation:{type:'string',enum:['portrait','landscape']},mode:{type:'string',enum:['fill','freeform']}}],
 ['set_appearance','切换预览的浅色、深色或系统主题。',{...tab,appearance:{type:'string',enum:['light','dark','system']}},['appearance']],
 ['snapshot','读取 Playwright AI 快照与原生控件引用，可用 selector 指定页面区域，也可取得 PNG。遇到验证或私密输入立即停止。',{...tab,screenshot:bool,depth:num,selector:str}],
 ['act','使用快照的 aria-ref 操作控件，或滚动和按键。禁止私密输入与人机验证。',{...tab,action:{type:'string',enum:['click','type','hover','select','drag','upload','press','scroll']},targetId:str,text:str,deltaY:num,deltaX:num,value:str,key:str,toTargetId:str,files:{type:'array',items:str}},['action']],
 ['evaluate','在预览中求值 JavaScript。返回最多 64 KiB，拒绝私密页面与凭证读取。',{...tab,expression:str},['expression']],
 ['wait_for','等待普通网页条件，遇到人机验证立即交还人工。',{...tab,text:str,selector:str,url:str,timeoutMs:num}],
 ['dialog','接受或取消普通网页对话框。私密内容请人工输入。',{...tab,accept:bool,promptText:str},['accept']],
 ['recording_start','开始录制当前非敏感预览，最大 50 MiB。',{...tab}],
 ['recording_stop','停止录制并导出 WebM。',{...tab}]
];
export const PREVIEW_TOOLS:DynamicToolDefinition[]=definitions.map(([name,description,properties,required])=>({name:'preview_'+name,description,inputSchema:{type:'object',properties,required:required??[],additionalProperties:false}}));
const options=[{id:'deny',label:'取消',allow:false},{id:'allow',label:'允许这一次',allow:true},{id:'allow_origin',label:'本对话此站点均允许',allow:true}];
const originOf=(url:unknown)=>{if(typeof url!=='string')return null;try{return new URL(url).origin;}catch{return null;}};
export class PreviewWorkspace{
 private snapshots=new Map<string,{bytes:Buffer;id:string}>();private recordings=new Map<string,{id:string;threadId:string;tabId?:string;file:string;complete:boolean}>();
 private allowedOrigins=new Map<string,Set<string>>();
 private recordingRoot:string;
 constructor(private readonly db:DuolaWorkDatabase,private readonly native?:PreviewNative,private readonly changed?:(threadId:string)=>void){
  this.recordingRoot=db.dbPath===':memory:'?path.join(os.tmpdir(),'dw-preview-recordings-'+process.pid):path.join(path.dirname(db.dbPath),path.parse(db.dbPath).name+'-preview-recordings');
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS v2_preview_recordings(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES v2_threads(id) ON DELETE CASCADE,tab_id TEXT,file_path TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'recording',bytes INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);`);
  db.sqlite.prepare("UPDATE v2_preview_recordings SET status='failed' WHERE status='recording'").run();
  for(const row of db.sqlite.prepare("SELECT * FROM v2_preview_recordings WHERE status='complete'").all())this.recordings.set(String(row.id),{id:String(row.id),threadId:String(row.thread_id),tabId:row.tab_id?String(row.tab_id):undefined,file:String(row.file_path),complete:true});
 }
 private enabled(threadId:string){const choice=this.db.getSetting<boolean|null>('preview.agent.'+threadId,null);return choice??this.db.sqlite.prepare('SELECT permission_mode FROM v2_threads WHERE id=?').get(threadId)?.permission_mode==='full_access';}
 get(threadId:string){const snapshot=this.snapshots.get(threadId);return{url:this.db.getSetting<string>('preview.url.'+threadId,''),agentAvailable:Boolean(this.native),agentEnabled:this.enabled(threadId),recordings:[...this.recordings.values()].filter(record=>record.threadId===threadId&&record.complete).map(record=>({id:record.id,url:'/api/v2/threads/'+encodeURIComponent(threadId)+'/preview/recording?id='+record.id})),snapshotUrl:snapshot?'/api/v2/threads/'+encodeURIComponent(threadId)+'/preview/snapshot?id='+snapshot.id:null};}
 update(threadId:string,patch:{url?:unknown;agentEnabled?:unknown}){if(patch.url!==undefined){const url=shareablePreviewUrl(patch.url);if(!url&&patch.url!=='')throw Object.assign(new Error('仅支持 HTTPS 或本机回环 HTTP 地址'),{statusCode:400});if((url??'')!==this.get(threadId).url){this.db.setSetting('preview.url.'+threadId,url??'');this.snapshots.delete(threadId);}}
  if(typeof patch.agentEnabled==='boolean')this.db.setSetting('preview.agent.'+threadId,patch.agentEnabled);this.changed?.(threadId);return this.get(threadId);}
 tools(threadId:string){return this.native&&this.enabled(threadId)?PREVIEW_TOOLS:[];}
 snapshot(threadId:string,id:string|null){const snapshot=this.snapshots.get(threadId);return snapshot?.id===id?snapshot.bytes:undefined;}
 async recording(threadId:string,id:string|null){const record=id&&this.recordings.get(id);if(!record||record.threadId!==threadId||!record.complete)return null;const stat=await fs.stat(record.file).catch(()=>null);return stat&&stat.size<=50*1024*1024?fs.readFile(record.file):null;}
 desktopDisconnected(){for(const[id,record]of this.recordings)if(!record.complete){this.db.sqlite.prepare("UPDATE v2_preview_recordings SET status='failed' WHERE id=?").run(id);this.recordings.delete(id);this.changed?.(record.threadId);}}
 async close(){this.desktopDisconnected();this.recordings.clear();this.snapshots.clear();this.allowedOrigins.clear();}
 async tool(threadId:string,name:string,args:Record<string,unknown>,mode:PermissionMode,approve?:(request:TurnApprovalRequest)=>Promise<string|null>,active:()=>boolean=()=>true,manual=false){
  if(!PREVIEW_TOOLS.some(tool=>tool.name===name))throw new Error('未知的预览工具');
  const invoke=async(operation:string,input:Record<string,unknown>={})=>{if(!this.native||!manual&&!this.enabled(threadId)||!active())throw new Error('当前回合没有预览浏览器权限');return this.native(threadId,operation,{...(typeof args.tabId==='string'?{tabId:args.tabId}:{}),...input});};
  if(mode==='read_only'&&name!=='preview_status')throw new Error('只读回合仅可查看预览状态');
  if(name==='preview_status')return invoke('status');
  const confirm=async(url:unknown,summary:string)=>{if(manual||mode==='full_access')return;
   const origin=originOf(url);
   if(origin&&this.allowedOrigins.get(threadId)?.has(origin))return;
   const choice=await approve?.({kind:'browser',title:'确认网页操作',summary,detail:origin??'当前预览',options});
   if(choice==='allow_origin'&&origin){let allowed=this.allowedOrigins.get(threadId);if(!allowed){allowed=new Set();this.allowedOrigins.set(threadId,allowed);}allowed.add(origin);return;}
   if(choice!=='allow')throw new Error('网页操作未获批准');};
  if(name==='preview_open'||name==='preview_navigate'){
   const url=normalizePreviewUrl(args.url);if(!url)throw new Error('仅支持 HTTPS 或本机回环 HTTP 地址');await confirm(url,'在预览中打开 '+new URL(url).origin);
   const result=await invoke(name==='preview_open'?'open':'navigate',{url,...(name==='preview_open'&&typeof args.profileId==='string'?{profileId:args.profileId}:{})});this.update(threadId,{url:result.url||url});return result;
  }
  const state=await invoke('status');
  if(name==='preview_resize')return invoke('resize',args);
  if(name==='preview_set_appearance')return invoke('set_appearance',{appearance:args.appearance});
  if(name==='preview_snapshot'){
   if(args.screenshot&&mode!=='full_access')await confirm(state.url,'共享当前网页截图');
   const{screenshotBase64,...snapshot}=await invoke('snapshot',{screenshot:args.screenshot===true,revision:state.revision,...(typeof args.depth==='number'?{depth:args.depth}:{}),...(typeof args.selector==='string'?{selector:args.selector}:{})});
   if(typeof screenshotBase64==='string'&&screenshotBase64.length<=8*1024*1024){const bytes=Buffer.from(screenshotBase64,'base64');if(bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new Error('预览未返回有效 PNG');const id=randomUUID();this.snapshots.set(threadId,{id,bytes});if(this.snapshots.size>6)this.snapshots.delete(this.snapshots.keys().next().value!);this.changed?.(threadId);
    return{...snapshot,screenshotUrl:this.get(threadId).snapshotUrl,image:{base64:screenshotBase64,mimeType:'image/png'}};}return snapshot;
  }
  if(name==='preview_act'){
   if(!['click','type','hover','select','drag','upload','press','scroll'].includes(String(args.action)))throw new Error('不支持的预览操作');
   if(args.action==='upload'){const workspace=this.db.workspaces.resolve(threadId);const root=workspace.effectiveHostKey==='local'?workspace.effectivePath:null;
    if(!root||!Array.isArray(args.files)||!args.files.length||args.files.length>20)throw new Error('请选择项目内的上传文件');for(const file of args.files){if(typeof file!=='string'||!isPathInWorkspace(String(root),file)||(await fs.stat(path.isAbsolute(file)?file:path.resolve(String(root),file))).isFile()!==true)throw new Error('仅可上传项目内的普通文件');}args={...args,files:args.files.map(file=>path.resolve(String(root),String(file)))};}
   const checked=await invoke('inspect',args);if(!['hover','scroll'].includes(String(args.action)))await confirm(checked.url,'执行网页 '+String(args.action)+' 操作：'+String(checked.label??''));
   return invoke('act',{...args,revision:checked.revision,targetStamp:checked.targetStamp});
  }
  if(name==='preview_evaluate'){await confirm(state.url,'在预览页面执行 JavaScript');return invoke('evaluate',{expression:args.expression,revision:state.revision});}
  if(name==='preview_wait_for')return invoke('wait_for',args);
  if(name==='preview_dialog'){await confirm(state.url,'处理网页对话框');return invoke('dialog',args);}
  if(name==='preview_recording_start'){
   await confirm(state.url,'录制当前预览画面');const id=randomUUID();const directory=this.recordingRoot;await fs.mkdir(directory,{recursive:true,mode:0o700});
   const file=path.join(directory,id+'.webm');const result=await invoke('recording_start',{file});const tabId=String(result.tabId??args.tabId??'default');
   this.recordings.set(id,{id,threadId,tabId,file,complete:false});this.db.sqlite.prepare('INSERT INTO v2_preview_recordings(id,thread_id,tab_id,file_path,created_at) VALUES(?,?,?,?,?)').run(id,threadId,tabId,file,new Date().toISOString());this.changed?.(threadId);return{recordingId:id};
  }
  if(name==='preview_recording_stop'){const record=[...this.recordings.values()].find(record=>record.threadId===threadId&&!record.complete&&(!args.tabId||record.tabId===args.tabId));if(!record)throw new Error('此对话没有正在录制的预览');
   const result=await invoke('recording_stop',{tabId:record.tabId});const stat=await fs.stat(record.file);if(stat.size>50*1024*1024){await fs.rm(record.file,{force:true});this.recordings.delete(record.id);throw new Error('录制超过 50 MiB，已取消保存');}
   record.complete=true;this.db.sqlite.prepare("UPDATE v2_preview_recordings SET status='complete',bytes=? WHERE id=?").run(stat.size,record.id);this.changed?.(threadId);return{...result,downloadUrl:'/api/v2/threads/'+encodeURIComponent(threadId)+'/preview/recording?id='+record.id};}
  throw new Error('未知预览操作');
 }
}
