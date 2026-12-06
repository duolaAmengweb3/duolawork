import type {DynamicToolDefinition,TurnDispatchInput} from './drivers/types.js';import type {PermissionMode} from '../shared/types.js';import type {ThreadEngine} from './threads.js';import type {Devices} from './devices.js';import type {HtmlRenders} from './html-render.js';import {redactSecrets} from './drivers/types.js';
export const DEBUG_TOOLS:DynamicToolDefinition[]=[
 ...['list','open','close','screenshot'].map(action=>({name:'device_'+action,description:{list:'列出本机 iOS 与 Android 模拟器。',open:'打开指定模拟器。',close:'关闭指定模拟器。',screenshot:'获取指定模拟器的 PNG 截图。'}[action]!,inputSchema:{type:'object',properties:{deviceId:{type:'string'}},required:action==='list'?[]:['deviceId'],additionalProperties:false}})),
 ...['preview','render'].map(action=>({name:'html_'+action,description:action==='preview'?'在隔离桌面视图预检自包含 HTML，返回 PNG、高度与控制台信息。':'将自包含 HTML 作为当前回复的交互式可视内容展示。使用自然高度与主题 CSS 变量。',inputSchema:{type:'object',properties:{html:{type:'string'},width:{type:'integer'},height:{type:'integer'},appearance:{type:'string',enum:['light','dark']}},required:['html'],additionalProperties:false}}))
];
export const DEBUG_TOOL_NAMES=new Set(DEBUG_TOOLS.map(tool=>tool.name));
export class DebugTools{
 constructor(readonly threads:ThreadEngine,readonly devices:Devices,readonly html:HtmlRenders){}
 tools(threadId:string){const thread=this.threads.getThread(threadId);return DEBUG_TOOLS.filter(tool=>!tool.name.startsWith('device_')||thread?.workspacePath&&!thread.workspaceNodeId);}
 async tool(threadId:string,messageId:string,name:string,args:Record<string,unknown>,mode:PermissionMode,approve?:TurnDispatchInput['onApproval'],alive=()=>true){
  if(!this.tools(threadId).some(tool=>tool.name===name)||mode==='read_only')throw new Error('当前回合没有此调试工具权限');
  if(mode!=='full_access'&&['device_open','device_close','device_screenshot'].includes(name)){
   const choice=await approve?.({kind:'permission',title:'确认模拟器操作',summary:DEBUG_TOOLS.find(tool=>tool.name===name)!.description,detail:redactSecrets(String(args.deviceId)),options:[{id:'deny',label:'取消',allow:false},{id:'allow',label:'允许这一次',allow:true}]});if(choice!=='allow')throw new Error('模拟器操作未获批准');}
  if(!alive())throw new Error('原回合已结束或权限已变化');
  if(name==='device_list')return this.devices.list();if(name==='device_open')return this.devices.open(args.deviceId);if(name==='device_close')return this.devices.stop(args.deviceId);if(name==='device_screenshot')return this.devices.screenshot(args.deviceId);
  if(name==='html_preview')return this.html.preview(threadId,args);if(name==='html_render'){const result=this.html.save(threadId,messageId,args);this.threads.emit({type:'thread.html_updated',threadId});return result;}
  throw new Error('未知调试工具');
 }
}
