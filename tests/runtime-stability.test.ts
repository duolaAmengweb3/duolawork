import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DuolaWorkDatabase } from '../src/server/db.js';
import { AcpStdioDriver, parseAcpUsage } from '../src/server/drivers/acp-driver.js';
import { CodexAppServerDriver, toCodexWireToolName } from '../src/server/drivers/codex-driver.js';
import { WebhookBotDriver } from '../src/server/drivers/webhook-bot-driver.js';
import { desktopTunnelConfig } from '../src/server/desktop-node-tunnels.js';
import { DuolaWorkApp } from '../src/server/app.js';
import { DuolaWorkNodeRunner } from '../src/node-runner/index.js';
import { readLegacyAgyHooks } from '../src/node-runner/legacy-hooks.js';
import { ScopedTurnMcp } from '../src/server/drivers/scoped-turn-mcp.js';
import { SPACE_AND_DUOLABASE_TOOLS } from '../src/server/drivers/types.js';
import type { DispatchAttemptRecord, MemberRecord } from '../src/shared/types.js';
import type { EnsuredSession, TurnStreamEvent } from '../src/server/drivers/types.js';

const fakeRpc = String.raw`
import fs from 'node:fs';
import readline from 'node:readline';
let usage = 0;
let pending;
let mcp;
let codexTaskCall;
const write = message => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message}) + '\n');
const notify = (method,params) => write({method,params});
const log = (name, value) => fs.appendFileSync(new URL(name,import.meta.url), JSON.stringify(value)+'\n');
const command = text => {
  const json = text.split('\n').at(-1);
  return json.startsWith('DWOPS ') ? JSON.parse(json.slice(6)) : null;
};
const finishCodex = (turnId, result) => {
  notify('item/agentMessage/delta',{threadId:'session',turnId,delta:JSON.stringify(result)});
  notify('turn/completed',{threadId:'session',turn:{id:turnId,status:'completed'}});
};
fs.appendFileSync('launches', process.pid+'\n');
for await (const line of readline.createInterface({input:process.stdin})) {
  const {id,method,params,result} = JSON.parse(line);
  if (id === 'fixture-task-tool' && !method) {
    finishCodex(codexTaskCall, result);
    continue;
  }
  if (id === 'fixture-acp-approval' && !method) {
    log('approval-response', result);
    write({ id: pending, result: { stopReason: 'end_turn' } });
    continue;
  }
  if (method === 'session/cancel') {
    fs.writeFileSync('cancelled','yes');
    if (pending) write({id:pending,result:{stopReason:'cancelled'}});
  }
  if (id === undefined) continue;
  const ok = result => write({id,result});
  switch(method) {
    case 'initialize': ok({agentCapabilities:{loadSession:true}}); break;
    case 'thread/start': {
      const tools = params.dynamicTools ?? [];
      const names = tools.map(tool => tool.name);
      log('codex-catalogs', tools);
      if (new Set(names).size !== names.length) write({id,error:{code:-32602,message:'duplicate dynamic tool name'}});
      else ok({thread:{id:'session'}});
      break;
    }
    case 'thread/resume': ok({thread:{id:'session'}}); break;
    case 'turn/start': {
      const turnId = 'turn-'+id;
      ok({turn:{id:turnId}});
      usage += 50;
      notify('thread/tokenUsage/updated',{threadId:'session',turnId,tokenUsage:{
        total:{inputTokens:usage},last:{inputTokens:50}
      }});
      const tool = command(params.input[0].text);
      if (tool) {
        codexTaskCall = turnId;
        write({id:'fixture-task-tool',method:'item/tool/call',params:{callId:'fixture-task-tool',tool:'hub_'+tool.name,arguments:tool.args}});
        break;
      }
      if (params.input[0].text !== 'empty') {
        notify('item/agentMessage/delta',{threadId:'session',turnId,delta:'done'});
      }
      notify('turn/completed',{threadId:'session',turn:{id:turnId,status:'completed'}});
      break;
    }
    case 'session/new': case 'session/resume':
      if (process.argv.includes('--accept-mcp')) {
        mcp = params.mcpServers[0];
        fs.appendFileSync('session-rpcs', JSON.stringify({ method, url: mcp?.url }) + '\n');
        ok({sessionId:'session'});
      } else if (params.mcpServers.length) write({id,error:{code:-32602,message:'MCP not supported'}});
      else ok({sessionId:'session'});
      break;
    case 'session/prompt': {
      if (process.argv.includes('--accept-mcp')) fs.appendFileSync('prompts', JSON.stringify(params.prompt[0].text)+'\n');
      if (params.prompt[0].text === 'cancel') { pending = id; break; }
      if (params.prompt[0].text === 'permission') {
        pending = id;
        write({ id:'fixture-acp-approval', method:'session/request_permission', params:{
          sessionId:'session', toolCall:{kind:'execute',title:'Fixture command'},
          options:[{kind:'allow_once',optionId:'allow',name:'Allow'}, {kind:'reject_once',optionId:'deny',name:'Deny'}]
        }});
        break;
      }
      const tool = command(params.prompt[0].text);
      if (tool) {
        const request = async (method, params) => {
          const response = await fetch(mcp.url, {
            method:'POST', headers:Object.fromEntries(mcp.headers.map(({name,value}) => [name,value])),
            body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})
          });
          return (await response.json()).result;
        };
        const catalog = await request('tools/list');
        log('acp-catalogs', catalog.tools);
        const toolResult = await request('tools/call', {name:tool.name,arguments:tool.args});
        notify('session/update',{sessionId:'session',update:{sessionUpdate:'agent_message_chunk',
          content:{type:'text',text:JSON.stringify(toolResult)}}});
        ok({stopReason:'end_turn'});
        break;
      }
      if (params.prompt[0].text !== 'empty') {
        notify('session/update',{sessionId:'session',update:{sessionUpdate:'agent_message_chunk',
          content:{type:'text',text:'done'}}});
      }
      ok({stopReason:'end_turn'});
      break;
    }
  }
}
`;

function fixtureMember(driverKind: MemberRecord['driverKind'], config: Record<string, unknown> = {}): MemberRecord {
  return {
    id: 'fixture', name: 'fixture', platformId: 'fixture', driverKind, location: 'local',
    status: 'ready', statusMessage: '', config,
    capabilities: { supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1 },
    createdAt: '', updatedAt: ''
  };
}

test('ACP reports a native permission denial when the provider ends without a reply', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-acp-approval-'));
  const script = path.join(cwd, 'agy');
  await fs.writeFile(script, '#!' + process.execPath + '\n' + fakeRpc, { mode: 0o700 });
  const driver = new AcpStdioDriver();
  const binding = { member: fixtureMember('acp-stdio', { command: script }), cwd, scopeKey: 'fixture',
    permissionMode: 'approval_required' as const };
  try {
    const { nativeSessionId } = await driver.ensureSession(binding);
    await assert.rejects(driver.runTurn({ ...binding, nativeSessionId, attemptId: 'native-denial', prompt: 'permission',
      onApproval: async approval => {
        assert.equal(approval.kind, 'command');
        return approval.options.find(option => !option.allow)?.id ?? null;
      } }), /未获批准/);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(cwd, 'approval-response'), 'utf8')),
      { outcome: { outcome: 'selected', optionId: 'deny' } });
  } finally { await driver.close(); await fs.rm(cwd, { force: true, recursive: true }); }
});

test('A local Gemini chat requires a final reply after tools and recovers missing delivery without replaying the user turn', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-acp-reply-recovery-'));
  const script = path.join(cwd, 'agy');
  await fs.writeFile(script, '#!' + process.execPath + '\n' + String.raw`
import fs from 'node:fs';
import readline from 'node:readline';
const sandbox = process.argv.includes('--sandbox');
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value}) + '\n');
const update = data => send({method:'session/update',params:{sessionId:'native-session',update:data}});
const log = (file,value) => fs.appendFileSync(new URL(file,import.meta.url),JSON.stringify(value)+'\n');
const chunk = text => update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
const tool = (id, status) => update({sessionUpdate:'tool_call_update',toolCallId:id,title:'搜索资料',status});
let servers=[],replayUpdates=[],onReplayLoad;
for await (const line of readline.createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (id === undefined) continue;
  const ok = result => send({id,result});
  switch (method) {
    case 'initialize': ok({agentCapabilities:{loadSession:true}}); break;
    case 'session/new': servers=params.mcpServers??[];ok({sessionId:'native-session'}); break;
    case 'session/resume':
      servers=params.mcpServers??[];
      log('resume', {sessionId:params.sessionId,sandbox,servers:params.mcpServers});
      ok({sessionId:'native-session',modes:{currentModeId:'default',availableModes:[{id:'plan'}]}});
      break;
    case 'session/set_mode': log('mode',params.modeId); ok({}); break;
    case 'session/load':
      log('load',{sessionId:params.sessionId});
      replayUpdates.forEach(update);ok({sessionId:'native-session'});
      {const wake=onReplayLoad;onReplayLoad=undefined;wake?.();}break;
    case 'session/prompt': {
      const text=params.prompt[0].text;
      log('prompt',{sandbox,text});
      const marker = /<duolawork-final:[a-f0-9-]+>/.exec(text)?.[0];
      if (sandbox) {
        const fixture = fs.readFileSync(new URL('scenario',import.meta.url),'utf8');
        if (fixture === '仍在进度') chunk('现在汇总，稍后给你结论。');
        else if (fixture === '缺少证据') chunk(marker.replace('-final:', '-incomplete:') + '\n已有两项记录，另外三项缺少来源。');
        else if (fixture === '恢复尝试工具') {
          tool('replayed-tool','in_progress');
          chunk(marker+'\n不应接受的结果');
        }
        else chunk(marker+'\n补齐的研究结论');
        ok({stopReason:'end_turn',usage:{modelRequests:1,inputTokens:10,outputTokens:4}});
      } else {
        const scenario = Array.from(text.matchAll(/验证样本「([^」]+)」/g)).at(-1)?.[1] ?? '';
        fs.writeFileSync(new URL('scenario',import.meta.url),scenario);
        if (scenario.startsWith('后台子任务')) {
          const onlyReplay=scenario==='后台子任务仅回放';
          const pendingText=onlyReplay?'正在等待既有子任务，不重复创建。':marker.replace('-final:', '-pending:')+'\n正在等待既有子任务，不重复创建。';
          replayUpdates=[{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'<duolawork-final:old-id>\n旧回合结果'}},
            {sessionUpdate:'user_message_chunk',content:{type:'text',text:'本轮请求'}},
            ...(onlyReplay?[{sessionUpdate:'tool_call',toolCallId:'native-timer',title:'Run schedule',status:'in_progress'}]:[]),
            ...(onlyReplay?[{sessionUpdate:'agent_message_chunk',content:{type:'text',text:marker+'\n旧结果，不应提前交付。'}}]:[]),
            {sessionUpdate:'agent_message_chunk',content:{type:'text',text:pendingText}}];
          if(onlyReplay){update({sessionUpdate:'tool_call',toolCallId:'native-timer',title:'Run schedule',status:'in_progress'});chunk(marker+'\n旧结果，不应提前交付。');}
          const lateTool=status=>onlyReplay?replayUpdates.push({sessionUpdate:'tool_call',toolCallId:'late-delivery',title:'保存文档',status}):tool('late-delivery',status);
          const lateChunk=value=>onlyReplay?replayUpdates.push({sessionUpdate:'agent_message_chunk',content:{type:'text',text:value}}):chunk(value);
          update({sessionUpdate:'tool_call_update',toolCallId:'native-child',title:'Run invoke_subagent',status:'completed',
            rawOutput:'Created the following subagent:\n'+JSON.stringify({conversationId:'native-child-id'})+'\nThe subagent will send you a message.'});
          chunk((scenario !== '后台子任务无标记'&&!onlyReplay ? marker.replace('-final:', '-pending:')+'\n' : '')+'正在等待既有子任务，不重复创建。');
          ok({stopReason:'end_turn',usage:{inputTokens:10,outputTokens:4}});
          const deliver=async()=>{
            lateTool('in_progress');
            try {
              const server=servers.find(server=>server.name==='duolawork-space');
              const response=await fetch(server.url,{method:'POST',headers:{'Content-Type':'application/json',...Object.fromEntries(server.headers.map(header=>[header.name,header.value]))},
                body:JSON.stringify({jsonrpc:'2.0',id:900,method:'tools/call',params:{name:'space_save_document',arguments:{title:'后台交付凭证'+(scenario==='后台子任务无标记'?' · 无标记':onlyReplay?' · 仅回放':''),content:'子任务结束后仍能正常交付'}}})});
              const receipt=await response.json();
              if (!response.ok||receipt.error||receipt.result?.isError)throw new Error(JSON.stringify(receipt));
              log('late-delivery',{ok:true});
              lateTool('completed');
              if(onlyReplay)replayUpdates.push({sessionUpdate:'tool_call_update',toolCallId:'late-delivery',rawOutput:'saved'});
              lateChunk(marker+'\n后台子任务与后续交付均已完成。');
            } catch(error) {
              log('late-delivery',{ok:false,error:String(error)});
              lateTool('failed');
              lateChunk(marker.replace('-final:', '-incomplete:')+'\n后台交付没有完成。');
            }
          };
          if(onlyReplay)onReplayLoad=()=>setTimeout(deliver,70);else setTimeout(deliver,70);
          break;
        }
        if (scenario === '短回复' || scenario === '短回复截断') chunk('正常简短回复');
        else {
          if (scenario && scenario !== '空白') chunk('先处理资料。\n');
          if (scenario === '过早交付') chunk(marker + '\n旧结果\n');
          const count = scenario === '有进度但无交付' ? 55 : 1;
          for (let i=0;i<count;i++) tool('web-'+i,
            scenario === '工具未结束' ? 'in_progress' : i<2 && count>1 ? 'failed' : 'completed');
          if (scenario === '明确交付' || scenario === '答复截断') {
            chunk(marker.slice(0,12));
            chunk(marker.slice(12) + '\r\n真实交付');
          } else if (scenario === '明确未完成') {
            chunk(marker.replace('-final:', '-incomplete:') + '\n数据源无响应。');
          } else if (scenario === '需要用户发布') {
            chunk(marker.replace('-final:', '-waiting:') + '\n已保存草稿，需要管理员发布后才能供其他成员使用。');
          } else if (scenario !== '空白') chunk('正在整理，马上给你结果。');
        }
        const stopReason = {拒绝:'refusal',答复截断:'max_tokens',短回复截断:'max_tokens',请求上限:'max_turn_requests'}[scenario];
        ok({stopReason:stopReason ?? 'end_turn',
          usage:{modelRequests:2,inputTokens:30,outputTokens:6}});
      }
      break;
    }
  }
}
`, { mode: 0o700 });
  const app = new DuolaWorkApp({ dbPath: path.join(cwd, 'db'), filesDir: path.join(cwd, 'files'),
    autoImportAgentHub: false, agentHubDir: cwd });
  const member = { ...fixtureMember('acp-stdio', { command: script }), platformId: 'antigravity' };
  try {
    app.db.setSetting('duolabase', { enabled: false });
    app.db.upsertMember(member);
    const thread = app.threads.createThread({ title: '研究对话', activeOwnerMemberId: member.id, workspacePath: cwd });
    const send = (scenario: string) => app.threads.sendUserMessage({ threadId: thread.id, body: `验证样本「${scenario}」` });
    const { agentMessage } = await send('有进度但无交付');
    assert.equal(agentMessage.turnStatus, 'completed');
    assert.equal(agentMessage.body, '补齐的研究结论');
    assert.equal(agentMessage.usage?.nativeTurns, 2);
    assert.equal(agentMessage.usage?.providerUsage.modelRequests, 3);
    assert.equal(agentMessage.usage?.providerUsage.totalTokens, 50);
    assert.ok(agentMessage.toolTrace?.some(tool => tool.name === '搜索资料'));
    assert.equal(agentMessage.toolTrace?.length, 55);
    const readLog = async (name: string) => (await fs.readFile(path.join(cwd,name),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    const prompts = await readLog('prompt');
    assert.equal(prompts.length, 2);
    assert.match(prompts[0].text, /有进度但无交付/);
    assert.match(prompts[0].text, /duolawork-final/);
    assert.equal(prompts[1].sandbox, true);
    assert.doesNotMatch(prompts[1].text, /有进度但无交付/);
    assert.deepEqual(await readLog('resume'), [{sessionId:'native-session',sandbox:true,servers:[]}]);
    assert.deepEqual(await readLog('mode'), ['plan']);

    await assert.rejects(send('拒绝'), /执行端拒绝了本轮请求/);
    assert.equal(app.threads.listMessages(thread.id).at(-1)?.turnStatus, 'failed');
    assert.equal((await readLog('prompt')).length, 3);

    for (const [scenario, result, turns] of [
      ['空白', '补齐的研究结论', 2],
      ['短回复', '正常简短回复', 1],
      ['明确交付', '真实交付', 1],
      ['过早交付', '补齐的研究结论', 2],
      ['答复截断', '补齐的研究结论', 2],
      ['请求上限', '补齐的研究结论', 2]
    ] as const) {
      const before = (await readLog('prompt')).length;
      const message = (await send(scenario)).agentMessage;
      assert.equal(message.body, result, scenario);
      assert.equal(message.turnStatus, 'completed', scenario);
      assert.equal((await readLog('prompt')).length - before, turns, scenario);
    }
    const firstBackground=(await send('后台子任务')).agentMessage;
    assert.equal(firstBackground.body,'后台子任务与后续交付均已完成。');
    assert.ok(app.space.listSpace(thread.id).items.some(item=>item.title==='后台交付凭证'));
    assert.deepEqual((await readLog('late-delivery')).at(-1),{ok:true});
    const unmarked=(await send('后台子任务无标记')).agentMessage;
    assert.equal(unmarked.body,'后台子任务与后续交付均已完成。',JSON.stringify(await readLog('late-delivery')));
    assert.equal(unmarked.usage?.nativeTurns,1);
    assert.equal(unmarked.usage?.providerUsage.observable,false);
    const promptsBeforeReplay=(await readLog('prompt')).length;
    const writesBeforeReplay=(await readLog('late-delivery')).length;
    const replayed=(await send('后台子任务仅回放')).agentMessage;
    assert.equal(replayed.body,'后台子任务与后续交付均已完成。');
    assert.equal(replayed.toolTrace?.find(tool=>tool.name==='Run schedule')?.status,'done');
    assert.equal((await readLog('prompt')).length-promptsBeforeReplay,1);
    assert.equal((await readLog('late-delivery')).length-writesBeforeReplay,1);
    assert.ok((await readLog('load')).length>0);
    assert.ok(app.space.listSpace(thread.id).items.some(item=>item.title==='后台交付凭证 · 仅回放'));
    assert.equal(app.registry.listAttempts({threadId:thread.id}).find(attempt=>attempt.id===replayed.attemptId)?.bridgeMeta?.duolaworkBackgroundReplay,true);
    const {url}=await app.listen(0,'127.0.0.1');
    const paired=app.nodeHub.pairNode({code:app.nodeHub.createPairingCode({kind:'cloud'}).code});
    const runner=new DuolaWorkNodeRunner({serverUrl:url,nodeToken:paired.nodeToken,name:'Remote delivery fixture',kind:'cloud',
      allowWorkspaceBrowse:true,allowedWorkspaceRoots:[cwd],members:[{id:'remote-delivery',name:'Remote delivery',platformId:'antigravity',localDriverKind:'acp-stdio',config:{command:script}}]});
    try {
      await runner.start();
      const remote=app.threads.createThread({title:'远端后台交付',activeOwnerMemberId:'remote-delivery',workspacePath:cwd,workspaceNodeId:paired.node.id});
      const message=(await app.threads.sendUserMessage({threadId:remote.id,body:'验证样本「后台子任务」'})).agentMessage;
      assert.equal(message.turnStatus,'completed');
      assert.equal(message.body,'后台子任务与后续交付均已完成。');
      assert.deepEqual((await readLog('late-delivery')).at(-1),{ok:true});
      assert.ok(app.space.listSpace(remote.id).items.some(item=>item.title==='后台交付凭证'));
      const replayed=(await app.threads.sendUserMessage({threadId:remote.id,body:'验证样本「后台子任务仅回放」'})).agentMessage;
      assert.equal(replayed.turnStatus,'completed');assert.equal(replayed.body,'后台子任务与后续交付均已完成。');
      assert.equal(app.registry.listAttempts({threadId:remote.id}).find(attempt=>attempt.id===replayed.attemptId)?.bridgeMeta?.duolaworkBackgroundReplay,true);
      assert.ok(app.space.listSpace(remote.id).items.some(item=>item.title==='后台交付凭证 · 仅回放'));
    } finally {await runner.close();}
    const waiting = (await send('需要用户发布')).agentMessage;
    assert.equal(waiting.turnStatus,'completed');
    assert.equal(waiting.completionState,'needs_user');
    assert.match(waiting.body,/需要管理员发布/);
    assert.doesNotMatch(waiting.body,/暂时未能收到回复|duolawork-waiting/);
    await assert.rejects(send('短回复截断'), /达到输出长度上限/);
    assert.equal(app.threads.listMessages(thread.id).at(-1)?.turnStatus, 'failed');
    for (const [scenario, failure, turns] of [
      ['仍在进度', /未交付最终回复/, 2],
      ['工具未结束', /未交付最终回复/, 1],
      ['恢复尝试工具', /未交付最终回复/, 2]
    ] as const) {
      const before = (await readLog('prompt')).length;
      await assert.rejects(send(scenario), failure, scenario);
      const message = app.threads.listMessages(thread.id).at(-1);
      assert.equal(message?.turnStatus, 'failed', scenario);
      assert.equal(message?.toolTrace?.length, 1, scenario);
      assert.equal((await readLog('prompt')).length - before, turns, scenario);
    }
    for (const [scenario, result, turns] of [
      ['明确未完成', /数据源无响应/, 1], ['缺少证据', /已有两项记录/, 2]
    ] as const) {
      const before = (await readLog('prompt')).length;
      const message = (await send(scenario)).agentMessage;
      assert.equal(message.turnStatus, 'completed', scenario);
      assert.equal(message.completionState, 'incomplete', scenario);
      assert.match(message.body, result);
      assert.doesNotMatch(message.body, /暂时未能收到回复|duolawork-incomplete/);
      assert.equal(app.registry.getAttempt(message.attemptId!)?.status, 'succeeded');
      assert.equal((await readLog('prompt')).length - before, turns, scenario);
    }
  } finally { await app.close(); await fs.rm(cwd, { force: true, recursive: true }); }
});

for (const kind of ['acp-stdio', 'codex-app-server'] as const) {
  test(`${kind} reuses one child, rejects empty replies and cleans up native processes`, async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-driver-'));
    const script = path.join(cwd, 'fake.mjs');
    await fs.writeFile(script, '#!' + process.execPath + '\n' + fakeRpc, { mode: 0o700 });
    const driver = kind === 'acp-stdio' ? new AcpStdioDriver() : new CodexAppServerDriver();
    const member = fixtureMember(kind, { command: script, ...(kind === 'acp-stdio' ? { args: ['--accept-mcp'] } : {}) });
    const duplicates = ['task_manage', 'task_manage', 'foo.bar', 'foo_bar']
      .map(name => ({ name, description: name, inputSchema: { type: 'object' } }));
    const binding = { member, cwd, scopeKey: 'fixture',
      dynamicTools: kind === 'codex-app-server' ? duplicates : undefined,
      mcpServers: kind === 'acp-stdio' ? [{ name: 'fixture', url: 'http://127.0.0.1:7777' }] : [] };
    try {
      let nativeSessionId: string | null = null;
      let existingBridgeMeta: EnsuredSession['bridgeMeta'];
      const events: TurnStreamEvent[] = [];
      for (let turn = 0; turn < 2; turn++) {
        const ensured: EnsuredSession = await driver.ensureSession({ ...binding, existingNativeSessionId: nativeSessionId, existingBridgeMeta });
        nativeSessionId = ensured.nativeSessionId;
        existingBridgeMeta = ensured.bridgeMeta;
        const result = await driver.runTurn({ ...binding, nativeSessionId: ensured.nativeSessionId, attemptId: 'fixture-'+turn, prompt: 'go' },
          event => events.push(event));
        assert.equal(result.text, 'done');
        if (kind === 'codex-app-server') assert.equal(result.providerUsage.inputTokens, 50);
      }
      if (driver instanceof AcpStdioDriver) {
        assert.equal(events.filter(event => event.toolId === 'acp-mcp-degraded').length, 0);
      } else {
        const catalog = JSON.parse((await fs.readFile(path.join(cwd, 'codex-catalogs'), 'utf8')).split('\n')[0]);
        assert.deepEqual(catalog.map((tool: { name: string }) => tool.name), ['hub_task_manage']);
      }
      const child = Number((await fs.readFile(path.join(cwd, 'launches'), 'utf8')).trim());
      assert.ok(Number.isInteger(child) && child > 0);
      await assert.rejects(driver.runTurn({ ...binding, nativeSessionId: nativeSessionId!, attemptId: 'empty', prompt: 'empty' }),
        /没有返回正文/);
      assert.throws(() => process.kill(child, 0), /ESRCH/);
      if (driver instanceof AcpStdioDriver) {
        const fresh = await driver.ensureSession(binding);
        let started!: () => void;
        const live = new Promise<void>(resolve => { started = resolve; });
        const run = assert.rejects(driver.runTurn({ ...binding, nativeSessionId: fresh.nativeSessionId,
          attemptId: 'cancel', prompt: 'cancel' }, event => { if (event.kind === 'started') started(); }), /已取消/);
        await live;
        assert.equal(await driver.abortTurn(member, { id: 'cancel' } as DispatchAttemptRecord), true);
        await run;
        assert.equal(await fs.readFile(path.join(cwd, 'cancelled'), 'utf8'), 'yes');
      }
    } finally {
      await driver.close();
      await fs.rm(cwd, { force: true, recursive: true });
    }
  });
}

test('Webhook callback is signed and reconciled exactly once after a process restart', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-webhook-'));
  const dbPath = path.join(root, 'test.sqlite');
  const member = fixtureMember('webhook-bot');
  let first = new DuolaWorkDatabase(dbPath);
  try {
    const webhook = new WebhookBotDriver(first);
    let token = '';
    member.config.localSimulator = (input: { callbackToken: string }) => { token = input.callbackToken; };
    const attempt = { id: 'webhook-test', nativeSessionId: 'fixed-bot:fixture' } as DispatchAttemptRecord;
    const pending = assert.rejects(webhook.runTurn({ member, cwd: root, scopeKey: 'webhook', attemptId: attempt.id,
      nativeSessionId: attempt.nativeSessionId!, prompt: 'hello' }), /SHUTDOWN/);
    assert.ok(token);
    await webhook.close();
    await pending;
    first.sqlite.close();
    first = new DuolaWorkDatabase(dbPath);
    const reopened = new WebhookBotDriver(first);
    assert.equal((await reopened.reconcileAttempt(member, attempt)).state, 'still_running');
    assert.throws(() => reopened.receiveCallback({ attemptId: attempt.id, callbackToken: 'invalid', text: 'forged' }), /签名/);
    assert.equal(reopened.receiveCallback({ attemptId: attempt.id, callbackToken: token, text: 'actual' }).status, 'accepted');
    assert.equal(reopened.receiveCallback({ attemptId: attempt.id, callbackToken: token, text: 'duplicate' }).status,
      'duplicate_noop');
    assert.throws(() => reopened.receiveCallback({ attemptId: attempt.id, callbackToken: 'invalid', text: 'forged' }), /签名/);
    assert.equal((await reopened.reconcileAttempt(member, attempt)).text, 'actual');
  } finally {
    if (first.sqlite.isOpen) first.sqlite.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('Desktop SSH accepts only a host alias and an unprivileged reverse port', () => {
  assert.deepEqual(desktopTunnelConfig('gemini-vps', 18780), { host: 'gemini-vps', remotePort: 18780 });
  for (const host of ['-oProxyCommand=foo', 'example invalid', 'host;evil', 'user@host']) {
    assert.throws(() => desktopTunnelConfig(host, 18780));
  }
  assert.throws(() => desktopTunnelConfig('gemini-vps', 80));
});

test('A paired execution node retains the Gemini member and chats across legacy imports', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-gemini-cutover-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'test.sqlite'), autoImportAgentHub: false, agentHubDir: root });
  const memberId = 'member_ccdf940ba6d3426da01b9f65048909e2';
  let runner: DuolaWorkNodeRunner | undefined;
  try {
    app.db.upsertMember({ ...fixtureMember('remote-bridge'), id: memberId, name: 'Gemini2VPS' });
    const thread = app.threads.createThread({ title: 'original chat', activeOwnerMemberId: memberId });
    app.db.sqlite.prepare(`
      INSERT INTO v2_handoff_cursors (thread_id,member_id,native_session_id,last_seen_seq,context_epoch,updated_at)
      VALUES (?,?,'legacy-session',2,'v1',?)
    `).run(thread.id, memberId, new Date().toISOString());
    const { url } = await app.listen(0, '127.0.0.1');
    const paired = app.nodeHub.pairNode({ code: app.nodeHub.createPairingCode({ kind: 'cloud' }).code });
    runner = new DuolaWorkNodeRunner({ serverUrl: url, nodeToken: paired.nodeToken, name: 'test executor',
      kind: 'cloud', members: [{ id: memberId, name: 'Gemini2VPS', platformId: 'antigravity', localDriverKind: 'mock' }] });
    await runner.start();
    app.db.importExistingAgentHubReadOnly(root);
    assert.equal(app.db.getMember(memberId)?.driverKind, 'remote-node');
    assert.equal(app.db.getMember(memberId)?.nodeId, paired.node.id);
    assert.equal(app.threads.getThread(thread.id)?.activeOwnerMemberId, memberId);
    assert.equal(app.db.sqlite.prepare('SELECT * FROM v2_handoff_cursors WHERE member_id=?').get(memberId), undefined);
  } finally {
    await runner?.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('An idle node runner stays alive and reconnects when the desktop tunnel drops', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-node-reconnect-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const config = path.join(root, 'node.json');
  await fs.writeFile(config, JSON.stringify({
    serverUrl: 'http://127.0.0.1:' + address.port,
    nodeToken: 'test-node', name: 'reconnect fixture', kind: 'cloud', members: []
  }));
  let connections = 0;
  const reconnected = new Promise<string>(resolve => {
    server.on('connection', socket => {
      socket.once('message', raw => {
        connections++;
        socket.send(JSON.stringify({ type: 'node.welcome' }), () => {
          if (connections === 1) socket.close();
          else resolve(JSON.parse(String(raw)).type);
        });
      });
    });
  });
  const runner = fileURLToPath(new URL('../src/node-runner/index.ts', import.meta.url));
  const child = spawn(process.execPath, ['--import', 'tsx', runner, '--config', config], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    const outcome = await Promise.race([
      reconnected, exited.then(([code]) => 'exit ' + code), delay(6000, 'timeout', { ref: false })
    ]);
    assert.equal(outcome, 'node.hello');
    assert.equal(connections, 2);
  } finally {
    child.kill();
    await exited;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('A remote ACP session reuses its MCP endpoint and emits only changed prompt context', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-warm-acp-'));
  const program = path.join(root, 'agy-fixture.mjs');
  await fs.writeFile(program, '#!' + process.execPath + '\n' + fakeRpc, { mode: 0o700 });
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'test.sqlite'), autoImportAgentHub: false, agentHubDir: root });
  let runner: DuolaWorkNodeRunner | undefined;
  try {
    const { url } = await app.listen(0, '127.0.0.1');
    const { nodeToken, node } = app.nodeHub.pairNode({ code: app.nodeHub.createPairingCode().code });
    const id = 'member_acp_with_long_fixture_identifier';
    runner = new DuolaWorkNodeRunner({ serverUrl: url, nodeToken, name: 'test executor', kind: 'local',allowWorkspaceBrowse:true,allowedWorkspaceRoots:[root],
      members: [{ id, name: 'Fixture Gemini', platformId: 'antigravity', localDriverKind: 'acp-stdio',
        config: { command: program, args: ['--accept-mcp'] } }] });
    await runner.start();
    const thread = app.threads.createThread({ title: 'original chat', activeOwnerMemberId: id, workspacePath: root, workspaceNodeId: node.id });
    app.workmates.create(thread.id, { isDefault: true });
    const send = async (body: string) => {
      const { agentMessage } = await app.threads.sendUserMessage({ threadId: thread.id, body });
      assert.equal(agentMessage.turnStatus, 'completed', agentMessage.body);
    };
    await send('第一轮');
    await send('紧接着第二轮');
    app.space.createDocument({ threadId: thread.id, title: '回归文档.md', content: '新增内容' });
    await send('第三轮');
    await send('第四轮');

    const rows = async (name: string) => (await fs.readFile(path.join(root, name), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    const rpc = await rows('session-rpcs');
    assert.equal(rpc.length, 1);
    assert.equal(rpc[0].method, 'session/new');
    assert.match(rpc[0].url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\//);
    const [first, second, third, fourth] = await rows('prompts');
    const brief = first.match(/<duolawork_v2_protocol[\s\S]+?<\/duolawork_v2_protocol>/)?.[0];
    assert.ok(brief && Buffer.byteLength(brief) <= 1650);
    assert.equal((first.match(/<duolawork_task>/g) ?? []).length, 1);
    assert.doesNotMatch(first, /\[WorkMate\]|activeMessageId|member_acp_with_long_fixture_identifier/);
    assert.equal(second, '紧接着第二轮');
    assert.match(third, /\[协作空间资料\][\s\S]+回归文档\.md/);
    assert.equal(fourth, '第四轮');
  } finally {
    await runner?.close();
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('Stable MCP scope authorizes only the live attempt and its filtered tools', async () => {
  const mcp = new ScopedTurnMcp();
  const allowed = SPACE_AND_DUOLABASE_TOOLS.find(t => t.name === 'duolabase:vault_list')!;
  const tools = [allowed, { ...allowed, name: 'duolabase:vault_reveal' }];
  const scope = { memberId: 'm', scopeKey: 'conversation', cwd: '/tmp', tools };
  try {
    const first = (await mcp.prepare({ ...scope, attemptId: 'first' }))!;
    const request = async (connection: typeof first, method: string, name?: string) =>
      (await fetch(connection.url, { method: 'POST', headers: connection.headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name } }) })).json();
    mcp.activate('first', async () => 'first');
    const catalog = await request(first, 'tools/list');
    assert.deepEqual(catalog.result.tools.map((tool: { name: string }) => tool.name), ['duolabase__vault_list']);
    assert.equal((await request(first, 'tools/call', 'duolabase__vault_list')).result.content[0].text, '"first"');
    const overlap = await mcp.prepare({ ...scope, attemptId: 'overlapping' });
    assert.notEqual(overlap?.url, first.url);
    mcp.release('first');
    assert.equal((await request(first, 'tools/call', 'duolabase__vault_list')).result.isError, true);
    const second = (await mcp.prepare({ ...scope, attemptId: 'second' }))!;
    assert.deepEqual(second, first);
    mcp.activate('second', async () => 'second');
    assert.equal((await request(second, 'tools/call', 'duolabase__vault_list')).result.content[0].text, '"second"');
    assert.equal((await request(second, 'tools/call', 'duolabase__vault_reveal')).result.isError, true);
    mcp.release('overlapping');
  } finally {
    mcp.close();
  }
});

test('Inline task operations preserve the template and reconcile a late deletion once', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-late-task-action-'));
  const app = new DuolaWorkApp({ dbPath: path.join(root, 'test.sqlite'), autoImportAgentHub: false, agentHubDir: root });
  try {
    const member = fixtureMember('mock');
    app.db.upsertMember(member);
    const thread = app.threads.createThread({ title: 'Bridge fallback', activeOwnerMemberId: member.id });
    const task = app.tasks.createOrUpdateTask({
      sourceThreadId: thread.id, title: 'Original', kind: 'scheduled', cronExpr: '0 4 1 1 *',
      leadMemberId: member.id, spec: { goal: 'Fixture' }
    }).task;
    const tag = (args: object) => '<duolawork_task>' + JSON.stringify({ taskId: task.id, ...args }) + '</duolawork_task>';
    app.registry.mockDriver.handlers.set(member.name, async () => ({ text: tag({ title: 'Updated' }) }));
    await app.threads.sendUserMessage({ threadId: thread.id, body: 'Update' });
    assert.equal(app.tasks.getTask(task.id)?.title, 'Updated');
    assert.equal(app.tasks.getTask(task.id)?.cronExpr, task.cronExpr);
    app.registry.mockDriver.handlers.set(member.name, async () => ({ text: tag({ action: 'pause' }) }));
    await app.threads.sendUserMessage({ threadId: thread.id, body: 'Pause' });
    assert.equal(app.tasks.getTask(task.id)?.status, 'paused');
    app.registry.mockDriver.handlers.set(member.name, async () => ({ text: 'Original delivery' }));
    const { agentMessage } = await app.threads.sendUserMessage({ threadId: thread.id, body: 'Delete' });
    app.db.sqlite.prepare('UPDATE v2_dispatch_attempts SET response_text = ? WHERE id = ?').run(tag({ action: 'delete' }), agentMessage.attemptId);
    app.db.sqlite.prepare('UPDATE v2_thread_messages SET inline_actions_applied = 0 WHERE id = ?').run(agentMessage.id);
    app.threads.syncReconciledThreadTurns();
    app.threads.syncReconciledThreadTurns();
    for (let i = 0; i < 10 && !app.threads.getMessage(agentMessage.id)?.body.includes('已处理'); i++) await delay(10);
    assert.equal(app.tasks.getTask(task.id), null);
    assert.match(app.threads.getMessage(agentMessage.id)?.body ?? '', /已处理 1 项任务操作/);
    assert.deepEqual(app.threads.syncReconciledThreadTurns(), []);
  } finally {
    await app.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});

for (const kind of ['codex-app-server', 'remote-node'] as const) {
  test(`${kind} uses the conversation tool catalog to manage only its own task family`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-task-tools-'));
    const program = path.join(root, 'fixture.mjs');
    await fs.writeFile(program, '#!' + process.execPath + '\n' + fakeRpc, { mode: 0o700 });
    const app = new DuolaWorkApp({ dbPath: path.join(root, 'test.sqlite'), autoImportAgentHub: false, agentHubDir: root });
    const id = 'task-fixture';
    const events: string[] = [];
    let node: DuolaWorkNodeRunner | undefined;
    try {
      const { url } = await app.listen(0, '127.0.0.1');
      if (kind === 'remote-node') {
        const { nodeToken } = app.nodeHub.pairNode({ code: app.nodeHub.createPairingCode().code });
        node = new DuolaWorkNodeRunner({ serverUrl: url, nodeToken, name: 'task fixture', kind: 'cloud',
          members: [{ id, name: 'fixture', platformId: 'antigravity', localDriverKind: 'acp-stdio',
            config: { command: program, args: ['--accept-mcp'] } }] });
        await node.start();
      } else {
        app.db.upsertMember({ ...fixtureMember(kind, { command: program }), id });
      }

      const main = app.threads.createThread({ title: 'Manager', activeOwnerMemberId: id });
      const mate = app.workmates.create(main.id, { title: 'Mate', memberId: id }).thread;
      const other = app.threads.createThread({ title: 'Separate', activeOwnerMemberId: id });
      const existing = app.tasks.createOrUpdateTask({
        sourceThreadId: other.id, title: 'Foreign', leadMemberId: id, kind: 'scheduled', cronExpr: '0 4 1 1 *',
        spec: { goal: 'Fixture' }
      }).task;
      app.threads.subscribe(event => { if (event.taskId) events.push(event.type + ':' + event.taskId); });
      const send = async (name: string, args: object, isTaskReceipt = false) => {
        const bodyText = 'DWOPS ' + JSON.stringify({ name, args });
        const { agentMessage } = isTaskReceipt
          ? await app.threads.receiveTaskResult(mate.id, id, 'fixture-receipt', bodyText)
          : await app.threads.sendUserMessage({ threadId: mate.id, body: bodyText });
        assert.equal(agentMessage.turnStatus, 'completed', agentMessage.body);
        const envelope = JSON.parse(agentMessage.body);
        const body = (envelope.contentItems ?? envelope.content)[0].text;
        const ok = envelope.success ?? !envelope.isError;
        return { ok, body: ok ? JSON.parse(body) : body, attemptId: agentMessage.attemptId! };
      };
      const created = await send('task_create_or_update', {
        title: 'Temporary', kind: 'scheduled', cronExpr: '0 4 1 1 *', timezone: 'UTC', leadMemberId: 'self', goal: 'Read only'
      });
      assert.equal(created.ok, true, created.body);
      const taskId = created.body.task.id;
      assert.equal(created.body.task.sourceThreadId, mate.id);
      const listing = await send('task_manage', { action: 'list' });
      assert.deepEqual(listing.body.tasks.map((task: { id: string }) => task.id), [taskId]);
      assert.equal(listing.body.tasks[0].cronExpr, '0 4 1 1 *');
      assert.match(app.tasks.getActiveTasksSummaryForThread(mate.id)[0], new RegExp(taskId + ' 状态=active'));

      const updated = await send('task_create_or_update', { taskId, title: 'Updated' });
      assert.equal(updated.body.task.id, taskId);
      assert.equal(updated.body.task.title, 'Updated');
      assert.equal(updated.body.task.cronExpr, '0 4 1 1 *');
      assert.equal(updated.body.task.timezone, 'UTC');
      assert.equal(updated.body.task.spec.goal, 'Read only');
      assert.equal(app.tasks.listTasks({ sourceThreadId: mate.id }).length, 1);
      for (const [action, expected] of [['pause', 'paused'], ['resume', 'active']]) {
        const changed = await send('task_manage', { action, taskId });
        assert.equal(changed.body.task.status, expected);
        assert.equal(app.tasks.getTask(taskId)?.scheduleEnabled, expected === 'active');
      }
      const bad = await send('task_manage', { action: 'delete', taskId: existing.id });
      assert.equal(bad.ok, false);
      assert.match(bad.body, /不属于本组对话/);
      const invalidUpdate = await send('task_create_or_update', { taskId: existing.id, title: 'Forbidden' });
      assert.equal(invalidUpdate.ok, false);
      assert.equal(app.tasks.getTask(existing.id)?.title, 'Foreign');
      const receipt = await send('task_manage', { action: 'delete', taskId }, true);
      assert.equal(receipt.ok, false);
      assert.ok(app.tasks.getTask(taskId));

      const authorize = async (claims: Parameters<typeof app.sandbox.issueScopedToken>[0], args: object) => {
        const { token } = app.sandbox.issueScopedToken(claims);
        return fetch(url + '/api/v2/agent-tools/call', { method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ toolName: 'task_manage', args }) });
      };
      const owner = { principalKind: 'thread_owner' as const, threadId: mate.id, memberId: id,
        toolPolicy: 'duolabase_full' as const, attemptId: 'scope-fixture' };
      assert.equal((await authorize(owner, { action: 'delete', taskId: existing.id })).status, 403);
      assert.equal((await authorize({ ...owner, attemptId: receipt.attemptId }, { action: 'list' })).status, 403);
      assert.equal((await authorize({ ...owner, principalKind: 'task_worker' }, { action: 'list' })).status, 403);

      const run = app.tasks.instantiateRun({ taskId, plannedSlotAt: 'test', triggerType: 'manual' }).run;
      const deleted = await send('task_manage', { action: 'delete', taskId });
      assert.equal(deleted.body.deleted, true);
      assert.equal(app.tasks.getTask(taskId), null);
      assert.equal(app.tasks.getRun(run.id), null);
      assert.equal(app.artifacts.getArtifact(run.finalArtifactId!)?.taskId, null);
      assert.ok(events.includes('task.deleted:' + taskId));
      assert.deepEqual((await send('task_manage', { action: 'list' })).body.tasks, []);

      if (kind === 'codex-app-server') {
        const workerRun = app.tasks.instantiateRun({ taskId: existing.id, plannedSlotAt: 'worker-catalog', triggerType: 'manual' }).run;
        await app.tasks.driveRun(workerRun.id);
      }
      const logName = kind === 'codex-app-server' ? 'codex-catalogs' : 'acp-catalogs';
      const catalogs = (await fs.readFile(path.join(root, logName), 'utf8')).trim().split('\n')
        .map(row => (JSON.parse(row) as Array<{ name: string }>).map(tool => tool.name));
      assert.ok(catalogs.every(names => new Set(names).size === names.length));
      const wire = kind === 'codex-app-server' ? toCodexWireToolName : (name: string) => name.replace(':', '__');
      assert.ok(catalogs.some(names => names.includes(wire('task_manage')) && names.includes(wire('duolabase:experience_suggest'))));
      assert.ok(catalogs.some(names => !names.includes(wire('task_manage'))));
      if (kind === 'codex-app-server') {
        const worker = catalogs.find(names => names.includes(wire('step_submit_result')));
        assert.ok(worker?.includes(wire('duolabase:memory_recall')) && !worker.includes(wire('task_manage')));
      }
      const sharedNames = SPACE_AND_DUOLABASE_TOOLS.map(tool => tool.name);
      assert.equal(new Set(sharedNames).size, sharedNames.length);
      assert.equal(new Set(sharedNames.map(toCodexWireToolName)).size, sharedNames.length);
    } finally {
      await node?.close();
      await app.close();
      await fs.rm(root, { force: true, recursive: true });
    }
  });
}

test('ACP reconciles read cache, write cache and reasoning without counting an inclusive input twice', () => {
  const receipt = parseAcpUsage({ inputTokens: 26119, cachedReadTokens: 21557, outputTokens: 2582, totalTokens: 50258 });
  assert.deepEqual(receipt, { observable: true, modelRequests: null, inputTokens: 47676,
    cachedInputTokens: 21557, uncachedInputTokens: 26119, outputTokens: 2582, totalTokens: 50258 });
  assert.deepEqual(parseAcpUsage({ inputTokens: 47676, cachedInputTokens: 21557, outputTokens: 2582, totalTokens: 50258 }), receipt);
  assert.deepEqual(parseAcpUsage({ input_tokens: 26119, cache_read_tokens: 21557, output_tokens: 2582 }), receipt);
  const withWrite = parseAcpUsage({ inputTokens: 100, cacheReadTokens: 20, cachedWriteTokens: 10,
    thoughtTokens: 4, outputTokens: 5, totalTokens: 139 });
  assert.deepEqual([withWrite.inputTokens, withWrite.uncachedInputTokens, withWrite.outputTokens], [130, 110, 9]);
});

test('Legacy hook retirement previews and backs up only matching DuolaWork hooks', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-hook-retire-'));
  try {
    const file = path.join(root, 'hooks.json');
    const old = { type: 'command', command: "'node' '/home/user/.config/duolawork-runtime/member_x/native-hook.mjs'" };
    const custom = { type: 'command', command: '/home/user/my-custom-hook' };
    const config = { 'duolawork-native-cli': { SessionStart: [old], PreInvocation: [old],
      PreToolUse: [{ matcher: '*', hooks: [old, custom] }], Stop: [old] }, other: { Stop: [custom] } };
    const text = JSON.stringify(config);
    await fs.writeFile(file, text, { mode: 0o600 });
    assert.deepEqual(readLegacyAgyHooks(file), { removed: 4 });
    assert.equal(await fs.readFile(file, 'utf8'), text);
    const result = readLegacyAgyHooks(file, true);
    assert.equal(result.removed, 4);
    assert.equal(await fs.readFile(result.backup!, 'utf8'), text);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {
      'duolawork-native-cli': { PreToolUse: [{ matcher: '*', hooks: [custom] }] }, other: { Stop: [custom] }
    });
    assert.deepEqual(readLegacyAgyHooks(file, true), { removed: 0 });
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

test('ACP background subagent settles without a final marker once subagents finish, without settling prematurely', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-acp-bg-tagless-'));
  const script = path.join(cwd, 'agy');
  const previousSettle = process.env.DUOLAWORK_ACP_BG_SETTLE_MS;
  process.env.DUOLAWORK_ACP_BG_SETTLE_MS = '150';
  await fs.writeFile(script, '#!' + process.execPath + '\n' + String.raw`
import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value}) + '\n');
const update = data => send({method:'session/update',params:{sessionId:'bg-session',update:data}});
for await (const line of readline.createInterface({input:process.stdin})) {
  const {id,method} = JSON.parse(line);
  if (id === undefined) continue;
  const ok = result => send({id,result});
  switch (method) {
    case 'initialize': ok({agentCapabilities:{loadSession:true}}); break;
    case 'session/new': ok({sessionId:'bg-session'}); break;
    case 'session/load': ok({sessionId:'bg-session'}); break;
    case 'session/prompt':
      update({sessionUpdate:'tool_call_update',toolCallId:'child-start',title:'Run invoke_subagent',status:'completed',
        rawOutput:JSON.stringify({conversationId:'child-job-1'})});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'后台子任务处理中，请稍候。'}});
      ok({stopReason:'end_turn',usage:{inputTokens:10,outputTokens:5}});
      setTimeout(() => {
        // Still running: emitting interim narration before subagent finishes must NOT prematurely settle.
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'子任务仍在执行中间步骤。'}});
      }, 60);
      setTimeout(() => {
        update({sessionUpdate:'subagent_update',conversationId:'child-job-1',state:'completed'});
        update({sessionUpdate:'tool_call_update',toolCallId:'publish-step',title:'上传并发布',status:'completed'});
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'无标记最终交付已完成。'}});
      }, 260);
      break;
  }
}
`, { mode: 0o700 });
  const app = new DuolaWorkApp({ dbPath: path.join(cwd, 'db'), filesDir: path.join(cwd, 'files'), autoImportAgentHub: false, agentHubDir: cwd });
  const member = { ...fixtureMember('acp-stdio', { command: script }), platformId: 'antigravity' };
  try {
    app.db.setSetting('duolabase', { enabled: false });
    app.db.upsertMember(member);
    const thread = app.threads.createThread({ title: '后台无标记兜底', activeOwnerMemberId: member.id, workspacePath: cwd });
    const startedAt = Date.now();
    const { agentMessage } = await app.threads.sendUserMessage({ threadId: thread.id, body: '执行长任务' });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 350, `Expected settle to wait for subagent completion (${elapsed}ms)`);
    assert.equal(agentMessage.turnStatus, 'completed');
    assert.equal(agentMessage.body, '无标记最终交付已完成。');
  } finally {
    if (previousSettle === undefined) delete process.env.DUOLAWORK_ACP_BG_SETTLE_MS;
    else process.env.DUOLAWORK_ACP_BG_SETTLE_MS = previousSettle;
    await app.close();
    await fs.rm(cwd, { force: true, recursive: true });
  }
});
