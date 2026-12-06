import assert from 'node:assert/strict';import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';import test from 'node:test';import {setTimeout as delay} from 'node:timers/promises';import {once} from 'node:events';import WebSocket from 'ws';import {chromium} from 'playwright';
import {DuolaWorkApp} from '../src/server/app.js';import {Devices,resolveAdbBinary} from '../src/server/devices.js';import {validateInlineHtml} from '../src/server/html-render.js';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1cAAAAASUVORK5CYII=','base64');
async function fixture(){const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-debug-'));const app=new DuolaWorkApp({dbPath:path.join(root,'db'),autoImportAgentHub:false,filesDir:path.join(root,'files'),staticWebDir:path.resolve('dist/web')});app.db.setSetting('duolabase',{enabled:false});
 const member=app.db.upsertMember({id:'m',name:'Debug fixture',platformId:'codex',location:'local',driverKind:'mock',config:{},status:'ready',statusMessage:'',capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
 const thread=app.threads.createThread({title:'Debugging tools',activeOwnerMemberId:member.id,workspacePath:root});const{url}=await app.listen(0,'127.0.0.1');return{root,app,thread,url,close:async()=>{await app.close();await fs.rm(root,{recursive:true,force:true});}};
}
async function eventually(fn:()=>boolean|Promise<boolean>){const until=Date.now()+7000;while(!await fn()){if(Date.now()>until)throw Error('Expected development state');await delay(30);}}
test('Native PTY accepts input and resize, replays a bounded buffer over authenticated WS and keeps raw output out of history',async()=>{
 const f=await fixture();const{app,thread,url,root}=f;const events:unknown[]=[];app.threads.subscribe(e=>events.push(e));
 try{await assert.rejects(app.terminals.create({cwd:'/'}),/系统目录/);await assert.rejects(app.terminals.create({threadId:thread.id,cwd:os.homedir()}),/工作区/);
  const terminal=await app.terminals.create({threadId:thread.id});app.terminals.input(terminal.id,"printf 'http://localhost:5173\\n'; node -e \"process.stdout.write('x'.repeat(80000)+'RING_END')\"\r");
  await eventually(()=>app.terminals.output(terminal.id).data.includes('RING_END')&&app.terminals.output(terminal.id).sequence>80000);
  const screen=app.terminals.output(terminal.id);assert.ok(Buffer.byteLength(screen.data)<=65540);assert.ok(screen.ports.includes(5173));assert.ok(!JSON.stringify(events).includes('RING_END'));
  app.terminals.resize(terminal.id,80,24);assert.throws(()=>app.terminals.resize(terminal.id,9999,2),/尺寸/);
  const base=url+'/api/v2/terminals/'+terminal.id;const{ticket}=await fetch(base+'/ticket',{method:'POST'}).then(r=>r.json());
  const ws=new WebSocket(base.replace('http:','ws:')+'/ws?ticket='+ticket,{headers:{Origin:url}});const message=await once(ws,'message');const replay=JSON.parse(String(message[0]));assert.equal(replay.type,'snapshot');assert.ok(replay.data.includes('RING_END'));ws.close();await once(ws,'close');
  const rejected=new WebSocket(base.replace('http:','ws:')+'/ws?ticket='+ticket,{headers:{Origin:url}});rejected.on('error',()=>{});const[,response]=await once(rejected,'unexpected-response');assert.equal((response as any).statusCode,403);rejected.terminate();
  assert.equal(app.adminStatus().activeTerminalCount,1);await app.terminals.stop(terminal.id);assert.equal(app.adminStatus().activeTerminalCount,0);
  assert.equal(app.db.sqlite.prepare('SELECT COUNT(*) AS count FROM v2_thread_messages').get()?.count,0);
  const job=await app.terminals.create({cwd:root,command:'printf JOB_OK'});await eventually(()=>app.terminals.output(job.id).exited);assert.match(app.terminals.output(job.id).data,/JOB_OK/);assert.equal(app.terminals.output(job.id).exitCode,0);
 }finally{await f.close();}
});
test('Device commands use known simulator IDs and exact execFile arguments; screenshots remain PNG',async()=>{
 const calls:{command:string;args:string[]}[]=[];const deviceId='11111111-2222-3333-4444-555555555555';const devices=new Devices((async(command:string,args:string[])=>{calls.push({command,args});
  if(args[0]==='simctl'&&args[1]==='list')return{stdout:JSON.stringify({devices:{'iOS fixture':[{udid:deviceId,name:'iPhone Fixture',state:'Booted',isAvailable:true}]}})};
  if(args.includes('-list-avds'))return{stdout:'Pixel_Fixture\n'};if(args[0]==='devices')return{stdout:'List of devices attached\nemulator-5554 device product:fixture\n'};
  if(args.includes('avd'))return{stdout:'Pixel_Fixture\nOK\n'};if(args.includes('screenshot')){await fs.writeFile(args.at(-1)!,png);return{stdout:''};}
  if(args.includes('screencap'))return{stdout:png};return{stdout:''};}) as any);
 const list=await devices.list();assert.equal(list.devices.length,2);await assert.rejects(devices.open('ios:; rm -rf /'),/不存在/);
 const ios=await devices.screenshot('ios:'+deviceId);assert.equal(devices.image(ios.url.split('/').at(-1)!)?.toString('hex'),png.toString('hex'));
 const android=await devices.screenshot('android:Pixel_Fixture');assert.equal(android.image?.mimeType,'image/png');assert.ok(calls.some(call=>call.args.join(' ')==='-s emulator-5554 exec-out screencap -p'));devices.close();
});
test('resolveAdbBinary prioritizes ANDROID_HOME, ANDROID_SDK_ROOT, Homebrew, /usr/local, then PATH fallback',()=>{
 assert.equal(resolveAdbBinary({ANDROID_HOME:'/custom/sdk'} as any,p=>p==='/custom/sdk/platform-tools/adb'||p==='/opt/homebrew/bin/adb'),'/custom/sdk/platform-tools/adb');
 assert.equal(resolveAdbBinary({ANDROID_SDK_ROOT:'/alt/sdk'} as any,p=>p==='/alt/sdk/platform-tools/adb'||p==='/opt/homebrew/bin/adb'),'/alt/sdk/platform-tools/adb');
 assert.equal(resolveAdbBinary({} as any,p=>p==='/opt/homebrew/bin/adb'||p==='/usr/local/bin/adb'),'/opt/homebrew/bin/adb');
 assert.equal(resolveAdbBinary({} as any,p=>p==='/usr/local/bin/adb'),'/usr/local/bin/adb');
 assert.equal(resolveAdbBinary({} as any,()=>false),'adb');
});
test('HTML validates natural height, survives a transcript fork and renders with isolated scripts, resize and theme synchronization',async()=>{
 assert.throws(()=>validateInlineHtml('<style>body{height:100%}</style>'),/自然高度/);assert.throws(()=>validateInlineHtml('<style>body{min-height:100vh}</style>'),/自然高度/);
 const f=await fixture();const{app,thread,url}=f;let calls=0;
 app.registry.mockDriver.handlers.set('m',async input=>{calls++;await input.onToolCall!('html_render',{html:'<div style="padding:16px"><h2>项目进度</h2><button id="expand" onclick="this.after(Object.assign(document.createElement(\'p\'),{textContent:\'更多进度信息\'}))">展开</button><div id="color" style="background:var(--background);color:var(--foreground)">自动跟随主题</div></div>',height:140,width:728});return{text:''};});
 const browser=await chromium.launch({channel:process.env.DUOLAWORK_TEST_BROWSER||'chromium'});
 try{const response=await app.threads.sendUserMessage({threadId:thread.id,body:'生成一段可视进度'});assert.equal(calls,1);assert.equal(response.agentMessage.htmlRenders?.length,1);
  const fork=app.threads.forkThread(thread.id,{upToMessageId:response.agentMessage.id});assert.equal(app.threads.listMessages(fork.id).at(-1)?.htmlRenders?.length,1);
  const page=await browser.newPage({viewport:{width:390,height:844}});await page.goto(url);const frame=page.frameLocator('iframe[title="HTML visualization"]').first();await frame.getByRole('heading',{name:'项目进度'}).waitFor();
  const iframe=page.locator('iframe[title="HTML visualization"]').first();assert.equal(await iframe.getAttribute('sandbox'),'allow-scripts');const before=(await iframe.boundingBox())!.height;await frame.getByRole('button',{name:'展开',exact:true}).click();await frame.getByText('更多进度信息',{exact:true}).waitFor();await page.waitForFunction(height=>Number(document.querySelector('iframe[title="HTML visualization"]')?.getBoundingClientRect().height)>height,before);
  assert.ok((await iframe.boundingBox())!.height>before);await page.evaluate(()=>document.documentElement.classList.add('dark'));await frame.locator('html.dark').waitFor({state:'attached'});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);const captures=process.env.DUOLAWORK_V4_CAPTURES;if(captures){await fs.mkdir(captures,{recursive:true});await page.screenshot({path:path.join(captures,'inline-html-phone-dark.png')});}
 }finally{await browser.close();await f.close();}
});
