import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DuolaWorkApp } from '../src/server/app.js';
import { MockDriver } from '../src/server/drivers/mock-driver.js';
import { normalizePreviewUrl } from '../src/shared/preview-protocol.js';
import { discoverGitWorkspace, gitWorkspaceStatus, gitWorkspaceDiff, discardGitFile, switchGitBranch } from '../src/server/git-workspace.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1cAAAAASUVORK5CYII=';
const member = { id: 'phase2', name: 'Preview fixture', platformId: 'codex', location: 'local', driverKind: 'mock',
  capabilities: { supportsIsolatedSessions:true, supportsSessionResume:true, supportsCancel:true, maxConcurrentRuns:1 },
  status:'ready', statusMessage:'', config:{} } as const;

test('Preview URL policy permits only HTTPS and exact loopback HTTP', () => {
  for (const [input, expected] of [[':3000', 'http://127.0.0.1:3000/'], ['http://localhost:5173/path','http://localhost:5173/path'],
    ['http://[::1]:8000','http://[::1]:8000/'], ['https://example.test/a','https://example.test/a']]) {
    assert.equal(normalizePreviewUrl(input), expected);
  }
  for (const input of ['file:///tmp/x','javascript:alert(1)','data:text/html,test','chrome://version','electron://settings',
    'vbscript:msgbox(1)','http://example.test','http://127.1:3000','http://0x7f000001','http://127.0.0.1.example.test',
    'https://name:password@example.test','http://localhost\\@example.test','//example.test',':65536']) {
    assert.equal(normalizePreviewUrl(input), null, input);
  }
});

test('Git status, index and worktree diffs, limits and single-file mutations use the selected repository only', async t => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-git-'));
  t.after(() => fs.rm(parent, { recursive:true, force:true }));
  const root = path.join(parent,'repository');
  await fs.mkdir(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd:root, stdio:['ignore','pipe','pipe'], encoding:'utf8' }).trim();
  git('init','-b','main');
  git('config','user.name','Workspace fixture');
  git('config','user.email','fixture@example.test');
  await fs.writeFile(path.join(root,'tracked.txt'),'base\n');
  await fs.writeFile(path.join(root,'secondary.txt'),'base\n');
  await fs.writeFile(path.join(root,'binary.dat'),Buffer.from([0,2,3]));
  git('add','--','tracked.txt','secondary.txt','binary.dat');
  git('commit','-m','Initial fixture');

  await fs.writeFile(path.join(root,'tracked.txt'),'staged\n');
  git('add','--','tracked.txt');
  await fs.appendFile(path.join(root,'tracked.txt'),'worktree\n');
  await fs.appendFile(path.join(root,'secondary.txt'),'preserve me\n');
  await fs.writeFile(path.join(root,'binary.dat'),Buffer.from([0,4,5]));
  await fs.writeFile(path.join(root,'large.txt'),'x'.repeat(220 * 1024));
  await fs.writeFile(path.join(root,'untracked space.txt'),'new file\n');
  await fs.writeFile(path.join(parent,'outside'),'external');
  await fs.symlink(path.join(parent,'outside'),path.join(root,'link'));

  const discovered = await discoverGitWorkspace(root);
  assert.ok(discovered);
  assert.equal(await discoverGitWorkspace(parent), null);
  const selection = await gitWorkspaceStatus(discovered);
  assert.equal(selection.branch,'main');
  assert.equal(selection.stagedCount,1);
  assert.equal(selection.unstagedCount,6);
  assert.deepEqual(selection.files.find(file => file.path === 'tracked.txt'),
    {path:'tracked.txt',status:'M',staged:true,unstaged:true,additions:2,deletions:1,isBinary:false});
  assert.equal(selection.files.find(file => file.path === 'binary.dat')?.isBinary,true);
  assert.match((await gitWorkspaceDiff(discovered,'tracked.txt')).diff,/\+staged[\s\S]+\+worktree/);
  assert.equal((await gitWorkspaceDiff(discovered,'binary.dat')).isBinary,true);
  assert.match((await gitWorkspaceDiff(discovered,'untracked space.txt')).diff,/\+new file/);
  const huge = await gitWorkspaceDiff(discovered,'large.txt');
  assert.equal(huge.truncated,true);
  assert.ok(Buffer.byteLength(huge.diff) <= 200 * 1024);
  for (const file of ['../outside', '.git/config', '.GIT/config', '/etc/hosts','link','tracked.txt/..']) {
    await assert.rejects(gitWorkspaceDiff(discovered,file), {statusCode:400});
    await assert.rejects(discardGitFile(discovered,file,'untracked'), {statusCode:400});
  }

  await assert.rejects(discardGitFile(discovered,'tracked.txt','untracked'), {statusCode:409});
  await discardGitFile(discovered,'tracked.txt','tracked');
  assert.equal(await fs.readFile(path.join(root,'tracked.txt'),'utf8'),'base\n');
  assert.equal(git('diff','--cached','--','tracked.txt'),'');
  assert.match(await fs.readFile(path.join(root,'secondary.txt'),'utf8'), /preserve me/);
  await discardGitFile(discovered,'untracked space.txt','untracked');
  await assert.rejects(fs.stat(path.join(root,'untracked space.txt')), {code:'ENOENT'});
  assert.equal(await fs.readFile(path.join(parent,'outside'),'utf8'),'external');

  for (const branch of ['-force','feature..oops','@{-1}','bad name','../bad']) {
    await assert.rejects(switchGitBranch(discovered,branch,true), {statusCode:400});
  }
  await switchGitBranch(discovered,'feature/preview',true);
  assert.equal(git('branch','--show-current'),'feature/preview');
  await switchGitBranch(discovered,'main',false);
  assert.equal(git('branch','--show-current'),'main');

  for (let i=0;i<510;i++) await fs.writeFile(path.join(root,'extra-' + i), 'x');
  const capped = await gitWorkspaceStatus(discovered);
  assert.equal(capped.files.length,500);
  assert.equal(capped.truncated,true);
});

test('Preview service tracks opt-in, asks before external actions, rechecks scope and shares a bounded screenshot', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-preview-service-'));
  const commands: Array<{id:string; op:string; args:Record<string,unknown>}> = [];
  let url = 'https://example.test/form';
  const app = new DuolaWorkApp({ dbPath:path.join(root,'db'), filesDir:path.join(root,'files'), agentHubDir:root, autoImportAgentHub:false,
    previewNative: async (id,op,args) => {
      commands.push({id,op,args});
      return op === 'snapshot' ? {title:'Fixture',screenshotBase64:png} :
        {url,revision:7,targetStamp:'exact-target',label:'Send'};
    } });
  t.after(async () => { await app.close(); await fs.rm(root,{recursive:true,force:true}); });
  app.db.upsertMember(member);
  const thread = app.threads.createThread({title:'Workspace',activeOwnerMemberId:member.id,permissionMode:'approval_required'});
  const base = (await app.listen(0,'127.0.0.1')).url + '/api/v2/threads/' + thread.id;
  const preview = app.preview;
  assert.equal(preview.tools(thread.id).length,0);
  await assert.rejects(preview.tool(thread.id,'preview_status',{},'full_access'), /没有预览浏览器权限/);
  const settings = await fetch(base + '/preview',{method:'PATCH',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({agentEnabled:true,url:url + '?token=private&tab=1'})}).then(response => response.json());
  assert.equal(settings.url,url + '?tab=1');
  assert.equal(preview.tools(thread.id).length,12);
  const action = {action:'click',targetId:'p_1'};
  await assert.rejects(preview.tool(thread.id,'preview_act',action,'approval_required',async ()=>'deny'),/未获批准/);
  assert.equal(commands.some(item=>item.op==='act'),false);
  let live = true;
  await assert.rejects(preview.tool(thread.id,'preview_act',action,'approval_required',
    async () => { live=false; return 'allow'; },() => live),/没有预览浏览器权限/);
  await preview.tool(thread.id,'preview_act',action,'approval_required',async card => {
    assert.match(card.detail ?? '',/^https:\/\/example\.test/);
    return 'allow';
  });
  assert.equal(commands.at(-1)?.args.targetStamp,'exact-target');
  assert.equal(commands.at(-1)?.args.revision,7);
  url = 'http://localhost:3000/';
  await preview.tool(thread.id,'preview_act',action,'full_access',async () => { throw Error('unexpected approval'); });
  const result = await preview.tool(thread.id,'preview_snapshot',{screenshot:true},'full_access');
  assert.ok(result.screenshotUrl);
  const image = await fetch(new URL(String(result.screenshotUrl),base));
  assert.equal(image.headers.get('Content-Type'),'image/png');
  assert.equal(image.headers.get('Cache-Control'),'no-store');
  assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'),png);
  assert.equal((await fetch(base + '/git/status').then(response => response.json())).isRepo,false);
});

test('ACP receives preview tools through the scoped MCP bridge and waits for the real approval record', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-preview-mcp-'));
  let actions = 0;
  const app = new DuolaWorkApp({ dbPath:path.join(root,'db'), filesDir:path.join(root,'files'), agentHubDir:root, autoImportAgentHub:false,
    previewNative: async (_id,op,args) => {
      if (op === 'act') {
        assert.equal(args.targetStamp,'send-button');
        actions++;
      }
      return {url:'https://example.test/form',revision:4,targetStamp:'send-button',label:'Send'};
    } });
  t.after(async () => { await app.close(); await fs.rm(root,{recursive:true,force:true}); });
  const acp = app.db.upsertMember({ ...member, driverKind:'acp-stdio' });
  const mock = new MockDriver();
  app.registry.register({kind:'acp-stdio',checkHealth:()=>mock.checkHealth(),ensureSession:input=>mock.ensureSession(input),
    runTurn:(input,onEvent)=>mock.runTurn(input,onEvent),reconcileAttempt:(member,attempt)=>mock.reconcileAttempt(member,attempt),
    abortTurn:()=>mock.abortTurn()});
  const thread = app.threads.createThread({title:'Preview approval',activeOwnerMemberId:acp.id,permissionMode:'approval_required'});
  const { url } = await app.listen(0,'127.0.0.1');
  app.preview.update(thread.id,{agentEnabled:true});
  mock.handlers.set(acp.id,async input=>{
    const mcp = input.mcpServers!.find(server=>server.name==='duolawork-space')!;
    const request = async (method:string,params:object={}) => (await fetch(mcp.url,{method:'POST',headers:mcp.headers,
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})).json();
    const catalog = await request('tools/list');
    assert.deepEqual(catalog.result.tools.map((tool:{name:string})=>tool.name).filter((name:string)=>name.startsWith('preview_')).sort(),
      ['preview_act','preview_dialog','preview_evaluate','preview_navigate','preview_open','preview_recording_start','preview_recording_stop','preview_resize','preview_set_appearance','preview_snapshot','preview_status','preview_wait_for']);
    const result = await request('tools/call',{name:'preview_act',arguments:{action:'click',targetId:'p_1'}});
    assert.ok(!result.result.isError);
    return {text:'Action approved'};
  });
  const turn = app.threads.sendUserMessage({threadId:thread.id,body:'Use the preview Send button'});
  try {
    let approval = app.threads.approvals.list(thread.id)[0];
    for (let n=0;!approval && n<100;n++) { await delay(10); approval = app.threads.approvals.list(thread.id)[0]; }
    assert.ok(approval);
    assert.equal(approval.title,'确认网页操作');
    assert.equal(actions,0);
    const answered = await fetch(url+'/api/v2/approvals/'+approval.id+'/respond',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({optionId:'allow'})});
    assert.equal(answered.status,200);
    assert.equal((await turn).agentMessage.body,'Action approved');
    assert.equal(actions,1);
  } finally { turn.catch(()=>{}); }
});
