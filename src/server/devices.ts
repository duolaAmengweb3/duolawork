import {execFile,spawn,type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';import fsSync from 'node:fs';import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import {randomUUID} from 'node:crypto';
const exec=promisify(execFile);const fail=(message:string)=>Object.assign(new Error(message),{statusCode:409});
export function resolveAdbBinary(env:NodeJS.ProcessEnv=process.env,exists:(filePath:string)=>boolean=fsSync.existsSync):string{
 const sdkRoot=env.ANDROID_HOME||env.ANDROID_SDK_ROOT||'';
 const candidates=[
  sdkRoot?path.join(sdkRoot,'platform-tools','adb'):'',
  path.join(os.homedir(),'Library','Android','sdk','platform-tools','adb'),
  '/opt/homebrew/bin/adb',
  '/usr/local/bin/adb'
 ].filter(Boolean);
 return candidates.find(candidate=>exists(candidate))??'adb';
}
export type DevDevice={id:string;platform:'ios'|'android';name:string;state:string;runtime?:string;serial?:string};
export class Devices{
 private owned=new Map<string,ChildProcess>();private images=new Map<string,{deviceId:string;bytes:Buffer}>();
 private cache?:{expires:number;data:{devices:DevDevice[];unavailable:string[]}};private pending?:Promise<{devices:DevDevice[];unavailable:string[]}>;
 private adb=resolveAdbBinary();private emulator=path.join(process.env.ANDROID_HOME||process.env.ANDROID_SDK_ROOT||path.join(os.homedir(),'Library/Android/sdk'),'emulator/emulator');
 constructor(private readonly run:typeof exec=exec){}
 async list(){if(this.cache&&this.cache.expires>Date.now())return this.cache.data;if(this.pending)return this.pending;const pending=this.readList();this.pending=pending;try{const data=await pending;this.cache={expires:Date.now()+2500,data};return data;}finally{if(this.pending===pending)this.pending=undefined;}}
 private async readList(){const devices:DevDevice[]=[];const unavailable:string[]=[];
  try{const result=await this.run('/usr/bin/xcrun',['simctl','list','devices','available','-j'],{timeout:15000,maxBuffer:4*1024*1024});
   for(const[runtime,list]of Object.entries(JSON.parse(String(result.stdout)).devices??{}))if(/ios/i.test(runtime))for(const item of list as any[])if(item.isAvailable!==false)
    devices.push({id:'ios:'+item.udid,platform:'ios',name:item.name,state:item.state,runtime});
  }catch{unavailable.push('iOS Simulator');}
  try{const avds=await this.run(this.emulator,['-list-avds'],{timeout:15000,maxBuffer:1024*1024});
   const live=await this.run(this.adb,['devices','-l'],{timeout:15000,maxBuffer:1024*1024});const names=new Map<string,string>();
   for(const line of String(live.stdout).split('\n')){const match=/^(emulator-\d+)\s+device\b/.exec(line);if(match){try{const info=await this.run(this.adb,['-s',match[1],'emu','avd','name'],{timeout:5000});names.set(String(info.stdout).split('\n')[0].trim(),match[1]);}catch{}}}
   for(const name of String(avds.stdout).split('\n').map(s=>s.trim()).filter(Boolean))devices.push({id:'android:'+name,platform:'android',name,state:names.has(name)?'Booted':'Shutdown',serial:names.get(name)});
  }catch{unavailable.push('Android Emulator');}
  return{devices,unavailable};
 }
 private async selected(id:unknown){if(typeof id!=='string')throw fail('请选择设备');const item=(await this.list()).devices.find(item=>item.id===id);if(!item)throw fail('设备不存在或开发工具不可用');return item;}
 async open(id:unknown){this.cache=undefined;const device=await this.selected(id);if(device.state==='Booted'){if(device.platform==='ios')await this.run('/usr/bin/open',['-a','Simulator','--args','-CurrentDeviceUDID',device.id.slice(4)],{timeout:10000});return device;}
  if(device.platform==='ios'){
   await this.run('/usr/bin/xcrun',['simctl','boot',device.id.slice(4)],{timeout:30000});
   await this.run('/usr/bin/open',['-a','Simulator','--args','-CurrentDeviceUDID',device.id.slice(4)],{timeout:10000});
   await this.run('/usr/bin/xcrun',['simctl','bootstatus',device.id.slice(4),'-b'],{timeout:120000,maxBuffer:1024*1024});
  }else{
   if(!this.owned.has(device.id)){const child=spawn(this.emulator,['-avd',device.name,'-no-snapshot-save',...(process.env.DUOLAWORK_DEVICE_HEADLESS==='1'?['-no-window']:[])],{stdio:'ignore',detached:true});
    this.owned.set(device.id,child);child.on('error',()=>this.owned.delete(device.id));child.on('exit',()=>this.owned.delete(device.id));child.unref();}
   const deadline=Date.now()+120000;while(Date.now()<deadline){this.cache=undefined;const current=(await this.list()).devices.find(item=>item.id===device.id);if(current?.serial){const result=await this.run(this.adb,['-s',current.serial,'shell','getprop','sys.boot_completed'],{timeout:5000});if(String(result.stdout).trim()==='1')return current;}await new Promise(r=>setTimeout(r,700));}
   throw fail('模拟器仍在启动，请稍后刷新设备列表');
  }this.cache=undefined;return{...device,state:'Booted'};
 }
 async stop(id:unknown){this.cache=undefined;const device=await this.selected(id);if(device.state!=='Booted')return{ok:true};
  if(device.platform==='ios')await this.run('/usr/bin/xcrun',['simctl','shutdown',device.id.slice(4)],{timeout:30000});
  else if(device.serial)await this.run(this.adb,['-s',device.serial,'emu','kill'],{timeout:10000});this.owned.delete(device.id);this.cache=undefined;return{ok:true};
 }
 async screenshot(id:unknown,includeImage=true){const device=await this.selected(id);if(device.state!=='Booted')throw fail('请先启动模拟器');let bytes:Buffer;
  if(device.platform==='ios'){const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'dw-device-'));try{const file=path.join(temporary,'screen.png');await this.run('/usr/bin/xcrun',['simctl','io',device.id.slice(4),'screenshot','--type=png',file],{timeout:15000});bytes=await fs.readFile(file);}finally{await fs.rm(temporary,{recursive:true,force:true});}}
  else{if(!device.serial)throw fail('模拟器连接尚未就绪');const result=await this.run(this.adb,['-s',device.serial,'exec-out','screencap','-p'],{encoding:'buffer',timeout:15000,maxBuffer:12*1024*1024} as any);bytes=Buffer.from(result.stdout);}
  if(bytes.length>12*1024*1024||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw fail('设备未返回有效 PNG');
  const key=randomUUID();this.images.set(key,{deviceId:device.id,bytes});if(this.images.size>6)this.images.delete(this.images.keys().next().value!);
  return{deviceId:device.id,url:'/api/v2/devices/screenshot/'+key,...(includeImage?{image:{mimeType:'image/png',base64:bytes.toString('base64')}}:{})};
 }
 image(id:string){return this.images.get(id)?.bytes;}
 close(){this.images.clear();/* A simulator is an independent development app and survives closing the workbench. */this.owned.clear();}
}
