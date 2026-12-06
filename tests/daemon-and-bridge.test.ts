import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import WebSocket from 'ws';
import { _electron as electron } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { DesktopHost, connectDesktopHost } from '../src/server/desktop-host.js';
import { runtimeProfile } from '../src/server/runtime-profile.js';
import { AcpStdioDriver } from '../src/server/drivers/acp-driver.js';
import type { MemberRecord } from '../src/shared/types.js';

const member = (command?: string): MemberRecord => ({ id:'fixture', name:'Fixture', platformId:'gemini',
  driverKind:command ? 'acp-stdio' : 'mock', location:'local', config:command ? {command,args:[]} : {}, status:'ready',statusMessage:'',
  capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1},
  createdAt:new Date().toISOString(),updatedAt:new Date().toISOString() });
const poll = async (check:()=>Promise<boolean>,ms=7000) => {
  const deadline=Date.now()+ms;
  while(!await check()) { if(Date.now()>deadline) throw Error('Expected background state'); await delay(40); }
};
const alive = (pid:number) => {try{process.kill(pid,0);return true;}catch{return false;}};
const fakeAcp = String.raw`
import readline from 'node:readline';
import fs from 'node:fs';
const send = data => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n');
for await (const line of readline.createInterface({input:process.stdin})) {
 const {id,method,params}=JSON.parse(line);
 if(id===undefined)continue;
 const ok = result => send({id,result});
 if(method==='initialize')ok({agentCapabilities:{loadSession:true}});
 else if(method==='session/new'||method==='session/resume') {
  if(fs.existsSync('reject-mcp')&&params.mcpServers.length)send({id,error:{code:-32602,message:'MCP fixture rejected Authorization: Bearer private-fixture-token'}});
  else ok({sessionId:'fixture-session'});
 } else if(method==='session/prompt') {
  fs.appendFileSync('prompt-count','1');
  setTimeout(()=>{
   send({method:'session/update',params:{sessionId:'fixture-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Background finished'}}}});
   ok({stopReason:'end_turn'});
  },fs.existsSync('slow')?3000:10);
 } else if(method==='session/cancel')ok({}); else ok({});
}
`;

test('Development profile uses separate database, files, runtime, port and no relay', () => {
  const prod=runtimeProfile({});const dev=runtimeProfile({DUOLAWORK_PROFILE:'dev'});
  assert.equal(prod.port,8780);assert.equal(dev.port,8790);
  for(const key of ['dbPath','filesDir','runtimeFile'] as const)assert.notEqual(prod[key],dev[key]);
  assert.equal(dev.enableRemoteAccess,false);
  assert.match(dev.userData!,/DuolaWork-dev$/);
  const isolated=runtimeProfile({DUOLAWORK_V2_TEST_MODE:'1',DUOLAWORK_V2_DB:'/tmp/isolated-test/db'});
  assert.equal(isolated.runtimeFile,'/tmp/isolated-test/db.runtime.json');
  assert.match(prod.filesDir,/duolawork-v2-files$/);
});

test('Desktop bridge authenticates loopback calls and reports a disconnected window without stopping HTTP',async()=>{
  const host=new DesktopHost('a'.repeat(43));
  const app=new DuolaWorkApp({dbPath:':memory:',autoImportAgentHub:false,desktopHost:host});
  const {url}=await app.listen(0);
  let client:ReturnType<typeof connectDesktopHost>|undefined;
  try {
    await assert.rejects(host.call('desktop.chooseDirectory'),/桌面端窗口未打开/);
    const denied=await new Promise<number>(resolve=>{
      const ws=new WebSocket(url.replace('http:','ws:')+'/api/v2/internal/desktop-host');
      ws.on('unexpected-response',(_req,res)=>{res.resume();ws.terminate();resolve(res.statusCode!);});ws.on('error',()=>{});
    });
    assert.equal(denied,403);
    client=connectDesktopHost(url,host.token,async(method,args)=>({method,...args}));await client.ready;
    assert.deepEqual(await host.call('desktop.chooseDirectory',{defaultPath:'/tmp'}),{method:'desktop.chooseDirectory',defaultPath:'/tmp'});
    client.close();await poll(async()=>!host.connected);
    await assert.rejects(host.call('preview.agent'),/桌面端窗口未打开/);
    assert.equal((await fetch(url+'/api/v2/health')).status,200);
    assert.equal((await fetch(url+'/api/v2/admin/drain',{method:'POST',headers:{Origin:'https://external.test'}})).status,403);
    const drain=await fetch(url+'/api/v2/admin/drain',{method:'POST'});assert.equal((await drain.json()).draining,true);
    assert.equal((await fetch(url+'/api/v2/threads/a/messages',{method:'POST'})).status,503);
    const readyUrl=url+'/api/v2/desktop-ready';
    const ready={method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+host.token},body:JSON.stringify({buildId:'drained-build'})};
    assert.equal((await fetch(readyUrl,{...ready,headers:{'Content-Type':'application/json'}})).status,403);
    assert.equal((await fetch(readyUrl,{...ready,headers:{...ready.headers,Origin:'https://external.test'}})).status,403);
    assert.equal((await fetch(readyUrl,ready)).status,200);
    assert.equal((await (await fetch(url+'/api/v2/health')).json()).renderedBuildId,'drained-build');
    assert.equal(app.adminStatus().draining,true,'Renderer readiness must not resume tasks');
    await fetch(url+'/api/v2/admin/resume',{method:'POST'});
    assert.equal(app.adminStatus().draining,false);
  } finally {client?.close();await app.close();}
});

test('Rejected MCP requires a fail-closed confirmation and consent expires after its turn',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-mcp-approval-'));
  const program=path.join(root,'agent.mjs');await fs.writeFile(program,'#!'+process.execPath+'\n'+fakeAcp,{mode:0o700});
  const driver=new AcpStdioDriver();
  await fs.writeFile(path.join(root,'reject-mcp'),'1');const m=member(program);
  const binding={member:m,cwd:root,scopeKey:'mcp',mcpServers:[{name:'fixture tools',url:'http://127.0.0.1:7777'}]};
  try {
    await assert.rejects(driver.ensureSession(binding),/工具连接未获批准/);
    let confirmations=0;
    const onApproval=async(request:any)=>{ confirmations++;assert.equal(request.kind,'mcp_connection');
      assert.match(request.detail,/fixture tools/);assert.doesNotMatch(request.detail,/private-fixture-token/);
      assert.equal(request.options[0].allow,false);return 'continue_without_mcp'; };
    for (const attemptId of ['first','second']) {
      const ensured=await driver.ensureSession({...binding,attemptId,onApproval});
      await driver.runTurn({...binding,attemptId,nativeSessionId:ensured.nativeSessionId,prompt:'go',onApproval});
    }
    assert.equal(confirmations,2);
    assert.equal(await fs.readFile(path.join(root,'prompt-count'),'utf8'),'11');
  } finally {await driver.close();await fs.rm(root,{recursive:true,force:true});}
});

test('MCP confirmation reaches the conversation card even with full access and denies without sending a prompt',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-mcp-card-'));
  const program=path.join(root,'agent.mjs');await fs.writeFile(program,'#!'+process.execPath+'\n'+fakeAcp,{mode:0o700});
  const app=new DuolaWorkApp({dbPath:path.join(root,'db'),autoImportAgentHub:false});
  app.db.setSetting('duolabase',{enabled:false});
  await fs.writeFile(path.join(root,'reject-mcp'),'1');const m=member(program);app.db.upsertMember(m);
  const thread=app.threads.createThread({title:'MCP approval',activeOwnerMemberId:m.id,workspacePath:root});
  try {
    const execution=app.threads.sendUserMessage({threadId:thread.id,body:'Use tools'}).catch(error=>error);
    await poll(async()=>app.threads.approvals.list(thread.id).length>0);
    const approval=app.threads.approvals.list(thread.id)[0];assert.equal(approval.kind,'mcp_connection');
    app.threads.approvals.respond(approval.id,'cancel');await execution;
    assert.equal(app.threads.approvals.list(thread.id).length,0);
    await assert.rejects(fs.access(path.join(root,'prompt-count')));
  } finally {await app.close();await fs.rm(root,{recursive:true,force:true});}
});

test('Detached Electron daemon finishes an active turn after quitting, survives a blocked UI and reconnects without a second daemon', {timeout:45_000},async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-daemon-shell-'));
  const dbPath=path.join(root,'db');const runtimeFile=dbPath+'.runtime.json';
  const program=path.join(root,'agent.mjs');await fs.writeFile(program,'#!'+process.execPath+'\n'+fakeAcp,{mode:0o700});
  const seed=new DuolaWorkApp({dbPath,autoImportAgentHub:false});seed.db.setSetting('duolabase',{enabled:false});
  await fs.writeFile(path.join(root,'slow'),'1');const m=member(program);seed.db.upsertMember(m);
  const thread=seed.threads.createThread({title:'Background task',activeOwnerMemberId:m.id,workspacePath:root});await seed.close();
  const {ELECTRON_RUN_AS_NODE:_node,NODE_OPTIONS:_opts,...env}=process.env;
  const launchEnv={...env,DUOLAWORK_PROFILE:'dev',DUOLAWORK_V2_DB:dbPath,DUOLAWORK_FILES_DIR:path.join(root,'files'),
    DUOLAWORK_V2_AUTO_IMPORT:'0',DUOLAWORK_RUNTIME_FILE:runtimeFile,DUOLAWORK_V2_USER_DATA:path.join(root,'userdata'),
    DUOLAWORK_V2_HEADLESS:'1',DUOLAWORK_V2_PORT:'0'};
  let shell:Awaited<ReturnType<typeof electron.launch>>|undefined;
  let state:any;
  try {
    shell=await electron.launch({args:[path.resolve('desktop/main.cjs')],env:launchEnv});
    await shell.firstWindow();await poll(async()=>{try{state=JSON.parse(await fs.readFile(runtimeFile,'utf8'));return true;}catch{return false;}});
    assert.equal((await fs.stat(runtimeFile)).mode&0o777,0o600);
    assert.equal(Buffer.from(state.bridgeToken,'base64url').length,32);
    const url=`http://127.0.0.1:${state.port}`;
    await fetch(url+'/api/v2/health');
    // A native synchronous unload dialog blocks this same main-process event loop.
    const blocked=shell.evaluate(async()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,800);});
    await delay(200);const start=performance.now();
    assert.equal((await fetch(url+'/api/v2/health')).status,200);
    assert.ok(performance.now()-start<50,'HTTP must remain below 50ms while Electron main is blocked');await blocked;
    const run=fetch(url+`/api/v2/threads/${thread.id}/messages`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({body:'Run in background'})});
    await poll(async()=>(await(await fetch(url+'/api/v2/admin/status')).json()).activeTurnCount>0);
    await shell.close();shell=undefined;
    assert.ok(alive(state.pid));assert.equal((await run).status,200);
    const completed=await(await fetch(url+`/api/v2/threads/${thread.id}`)).json();
    assert.ok(completed.messages.some((message:any)=>message.body==='Background finished'));
    shell=await electron.launch({args:[path.resolve('desktop/main.cjs')],env:{...launchEnv,DUOLAWORK_STOP_DAEMON_ON_QUIT:'1'}});
    await shell.firstWindow();assert.equal(JSON.parse(await fs.readFile(runtimeFile,'utf8')).pid,state.pid);
    await shell.close();shell=undefined;await poll(async()=>!alive(state.pid));
    await assert.rejects(fs.access(runtimeFile));
  } finally {
    await shell?.close().catch(()=>{});
    if(state?.pid&&alive(state.pid)){process.kill(state.pid,'SIGTERM');await poll(async()=>!alive(state.pid));}
    await fs.rm(root,{recursive:true,force:true});
  }
});

test('Upgrade drains until idle and preserves an unchanged server',async()=>{
  const {prepareServerUpgrade}=await import(new URL('../scripts/activate-helpers.mjs',import.meta.url).href);
  const calls:string[]=[];let active=2;
  const request=async(url:string,options:any)=>{calls.push(options.method+' '+url.split('/').pop());
    return {ok:true,json:async()=>({pid:42,serverSha256:'old',activeTurnCount:active})} as Response;};
  const upgrade=await prepareServerUpgrade({buildInfo:{serverSha256:'new'},request,pause:async()=>{active--;},onProgress:()=>{}});
  assert.equal(upgrade.keepServer,false);assert.equal(calls.filter(call=>call==='POST drain').length,1);assert.equal(active,0);
  calls.length=0;active=5;
  const hot=await prepareServerUpgrade({buildInfo:{serverSha256:'old'},request,onProgress:()=>{}});
  assert.equal(hot.keepServer,true);assert.equal(calls.includes('POST drain'),false);
});
