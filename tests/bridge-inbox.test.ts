import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DuolaWorkApp } from '../src/server/app.js';
import { BridgeInbox } from '../src/server/bridge-inbox.js';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw2-inbox-'));
  const app = new DuolaWorkApp({dbPath: path.join(dir,'test.sqlite'), autoImportAgentHub: false});
  const member = app.db.upsertMember({id:'grok',name:'grok1',platformId:'grok-bot',driverKind:'mock',location:'remote-bridge',
    status:'ready',statusMessage:'ready',config:{},capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:false,maxConcurrentRuns:1}});
  const thread = app.threads.createThread({title:'日报群',activeOwnerMemberId:member.id});
  app.registry.mockDriver.handlers.set(member.id, async () => ({text:'原来的接管回复'}));
  await app.threads.sendUserMessage({threadId:thread.id,body:'每天三班发到这里'});
  const attempt = app.registry.listAttempts({threadId:thread.id})[0];
  app.db.sqlite.prepare('UPDATE v2_dispatch_attempts SET bridge_meta_json=? WHERE id=?')
    .run(JSON.stringify({bridgeChannelId:'native',bridgeMessageId:'request'}),attempt.id);
  app.db.sqlite.prepare('UPDATE v2_member_workspace_sessions SET bridge_meta_json=? WHERE thread_id=? AND member_id=?')
    .run(JSON.stringify({bridgeChannelId:'native'}),thread.id,member.id);
  app.db.upsertMember({...member,driverKind:'remote-bridge',config:{remoteMode:'hub-channel'}});
  const driver = app.registry.getDriver('remote-bridge') as any;
  const original = driver.readChannelInbox;
  const message = (number: number, patch: any = {}) => ({id:'native_'+number,number,authorId:'grok',scopeId:'native',
    type:'message',purpose:'result',replyTo:'request',createdAt:'2026-12-12T06:00:00Z',body:'完整日报 '+number,...patch});
  const configure = () => app.bridgeInbox.configure(thread.id,{memberId:'grok',channelId:'native',enabled:true,since:'2026-12-12T00:00:00Z'});
  const bodies = () => app.threads.listMessages(thread.id).filter(m=>m.authorKind==='agent').map(m=>m.body);
  return {app,thread,driver,message,configure,bodies,cleanup:async()=>{
    driver.readChannelInbox = original; await app.close(); fs.rmSync(dir,{recursive:true,force:true});
  }};
}

test('native routine replies arrive without active attempts, in order, exactly once across restart and cursor replay', async () => {
  const f = await fixture();
  try {
    const calls: Array<number|undefined> = [];
    f.driver.readChannelInbox = async (_m: unknown,_c: unknown,before?: number) => {
      calls.push(before);
      return before === undefined ? {channel:{id:'native'},messages:[f.message(3)],before:3} :
        {channel:{id:'native'},messages:[f.message(2),f.message(1)],before:null};
    };
    assert.equal(await f.app.bridgeInbox.tick(),0,'no opt-in means no network and no import');
    assert.equal(calls.length,0);
    f.configure();
    const attempts = f.app.registry.listAttempts().length;
    assert.equal(await f.app.bridgeInbox.tick(),3);
    assert.deepEqual(f.bodies().slice(-3),['完整日报 1','完整日报 2','完整日报 3']);
    assert.deepEqual(calls,[undefined,3]);
    const restarted = new BridgeInbox(f.app.db,f.app.threads,f.app.registry);
    assert.equal(await restarted.tick(),0);
    const state = f.app.bridgeInbox.list(f.thread.id)[0];
    f.app.db.setSetting('bridge-inbox:'+f.thread.id+':grok',{...state,afterNumber:0});
    assert.equal(await restarted.tick(),0,'same native receipt is not duplicated even if cursor was lost');
    assert.equal(f.app.registry.listAttempts().length,attempts,'import never calls the model');
  } finally { await f.cleanup(); }
});

test('inbox rejects cross-scope and normal turn outputs, and transient read failure preserves the cursor', async () => {
  const f = await fixture();
  try {
    assert.throws(()=>f.app.bridgeInbox.configure(f.thread.id,{memberId:'grok',channelId:'unrelated',enabled:true}),/已有绑定/);
    f.configure();
    f.driver.readChannelInbox = async () => { throw new Error('temporary network failure'); };
    assert.equal(await f.app.bridgeInbox.tick(),0);
    assert.equal(f.app.bridgeInbox.list()[0].afterNumber,0);
    assert.match(f.app.bridgeInbox.list()[0].lastError!,/temporary/);
    f.driver.readChannelInbox = async () => ({channel:{id:'native'},messages:[
      f.message(1,{authorId:'other'}), f.message(2,{scopeId:'other'}), f.message(3,{replyTo:'other'}),
      f.message(4,{usageTurnId:'ordinary-turn'}),f.message(5,{body:'原来的接管回复'}),
      f.message(6,{createdAt:'2026-12-11T00:00:00Z'}), f.message(7,{purpose:'commentary'}), f.message(8)
    ],before:null});
    assert.equal(await f.app.bridgeInbox.tick(),1);
    assert.equal(f.bodies().at(-1),'完整日报 8');
    assert.equal(f.app.bridgeInbox.list()[0].lastError,null);
  } finally { await f.cleanup(); }
});

test('disabling an inbox while the read is pending prevents a late import', async () => {
  const f = await fixture();
  try {
    f.configure();
    let release!: (v:any)=>void;
    f.driver.readChannelInbox = () => new Promise(resolve=>{ release=resolve; });
    const pending = f.app.bridgeInbox.tick();
    f.app.bridgeInbox.configure(f.thread.id,{memberId:'grok',channelId:'native',enabled:false});
    release({channel:{id:'native'},messages:[f.message(1)],before:null});
    assert.equal(await pending,0);
    assert.equal(f.app.bridgeInbox.list()[0].enabled,false);
    assert.ok(!f.bodies().includes('完整日报 1'));
  } finally { await f.cleanup(); }
});

test('compatibility worker imports the full real HTTP payload without restoring another live queue or running a model', async () => {
  const f = await fixture();
  const body = '# 完整日报\n' + '真实正文与信源。'.repeat(800);
  const methods: string[] = [];
  const server = http.createServer((req,res)=>{
    methods.push(req.method!);
    res.setHeader('content-type','application/json');
    if (req.method === 'PATCH') { res.end(JSON.stringify({thread:{id:f.thread.id}})); return; }
    assert.equal(req.headers.authorization,'Bearer fixture-private');
    res.end(JSON.stringify({channel:{id:'native'},messages:[f.message(1,{body})],before:null}));
  });
  try {
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const port = (server.address() as any).port;
    const config = f.app.db.dbPath+'.hub.json';
    fs.writeFileSync(config,JSON.stringify({endpoint:'http://127.0.0.1:'+port,adminKey:'fixture-private'}));
    const member = f.app.db.getMember('grok')!;
    f.app.db.upsertMember({...member,config:{...member.config,agentHubConfigPath:config}});
    f.app.db.sqlite.prepare(`INSERT INTO v2_thread_queue
      (id,thread_id,position,body,status,created_at,updated_at) VALUES ('live-queue',?,1,'keep me','dispatching','now','now')`).run(f.thread.id);
    const attempts = f.app.registry.listAttempts();
    const run = promisify(execFile);
    const args = ['--import','tsx','scripts/bridge-inbox-worker.ts','--db',f.app.db.dbPath,'--thread',f.thread.id,
      '--member','grok','--channel','native','--since','2026-12-12T00:00:00Z','--server','http://127.0.0.1:'+port,'--once'];
    const first = await run(process.execPath,args,{cwd:process.cwd()});
    assert.match(first.stdout,/"delivered":1/);
    assert.equal(f.bodies().at(-1),body);
    assert.equal(f.app.db.sqlite.prepare("SELECT status FROM v2_thread_queue WHERE id='live-queue'").get()!.status,'dispatching');
    assert.deepEqual(f.app.registry.listAttempts(),attempts);
    const second = await run(process.execPath,args,{cwd:process.cwd()});
    assert.match(second.stdout,/"delivered":0/);
    assert.deepEqual(methods,['GET','PATCH','GET']);
  } finally { server.close(); await f.cleanup(); }
});
