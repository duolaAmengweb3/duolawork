import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { DuolaWorkApp } from '../src/server/app.js';
import { createAcpDeltaFilter } from '../src/server/drivers/acp-driver.js';
import type { MemberRecord } from '../src/shared/types.js';

function acpMember(command: string): MemberRecord {
  return {
    id: 'mem_acp_live',
    name: 'Antigravity',
    platformId: 'antigravity',
    driverKind: 'acp-stdio',
    location: 'local',
    status: 'ready',
    statusMessage: '',
    config: { command },
    capabilities: {
      supportsIsolatedSessions: true,
      supportsSessionResume: true,
      supportsCancel: true,
      maxConcurrentRuns: 1
    },
    createdAt: '',
    updatedAt: ''
  };
}

test('createAcpDeltaFilter strips chunk-split protocol markers, preserves literals, and formats tool paragraph breaks', () => {
  const rid = 'reply-42';
  const f1 = createAcpDeltaFilter(rid);
  let out1 = '';
  out1 += f1.push('<duolawork-fi');
  out1 += f1.push(`nal:${rid}>`);
  out1 += f1.push('\r');
  out1 += f1.push('\nPure final answer where a < b');
  assert.equal(out1, 'Pure final answer where a < b');

  const f2 = createAcpDeltaFilter(rid);
  let out2 = '';
  out2 += f2.push('先检查配置。');
  f2.onToolBoundary();
  out2 += f2.push('\n下一步跑测试。');
  f2.onToolBoundary();
  out2 += f2.push(`<duolawork-pending:${rid}>\n后台等待\n<duolawork-incomplete:${rid}>\n尚缺一步\n<duolawork-waiting:${rid}>\r\n请确认\n<duolawork-final:${rid}>\n完成！`);
  assert.equal(out2, '先检查配置。\n\n下一步跑测试。\n\n后台等待\n\n尚缺一步\n\n请确认\n\n完成！');

  // When !replyId (e.g. cloud node RPC turn), tool boundaries still insert clean paragraph breaks
  const fRaw = createAcpDeltaFilter('');
  let outRaw = '';
  outRaw += fRaw.push('Reading files');
  fRaw.onToolBoundary();
  outRaw += fRaw.push('Done reading.');
  assert.equal(outRaw, 'Reading files\n\nDone reading.');
});

test('ACP multi-tool turn streams live mid-turn deltas and stores clean body + interleaved progressNotes', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-acp-commentary-'));
  const script = path.join(cwd, 'agy');
  await fs.writeFile(script, '#!' + process.execPath + '\n' + String.raw`
import readline from 'node:readline';
const send = v => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n');
const update = data => send({ method: 'session/update', params: { sessionId: 'sess-1', update: data } });
const chunk = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const tool = (id, title, status, rawInput) => update({ sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update', toolCallId: id, title, status, rawInput });
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const ok = result => send({ id, result });
  if (method === 'initialize') ok({ agentCapabilities: { loadSession: true } });
  else if (method === 'session/new' || method === 'session/resume') ok({ sessionId: 'sess-1', modes: { currentModeId: 'default', availableModes: [{ id: 'plan' }] } });
  else if (method === 'session/set_mode') ok({});
  else if (method === 'session/prompt') {
    const marker = /<duolawork-final:[a-f0-9-]+>/.exec(params.prompt[0].text)?.[0] ?? '';
    chunk('先查看项目配置文件。\n');
    tool('t1', 'view_file', 'in_progress', { file_path: 'config.json' });
    tool('t1', 'view_file', 'completed', { file_path: 'config.json' });
    chunk('正在运行集成校验，马上给出结果。');
    tool('t2', 'run_shell_command', 'in_progress', { command: 'npm test' });
    tool('t2', 'run_shell_command', 'completed', { command: 'npm test' });
    chunk('\n' + marker.slice(0, 14));
    chunk(marker.slice(14) + '\n已完成检查：配置与测试全部通过。');
    ok({ stopReason: 'end_turn', usage: { modelRequests: 2, inputTokens: 20, outputTokens: 15 } });
  }
}
`, { mode: 0o700 });

  const app = new DuolaWorkApp({
    dbPath: path.join(cwd, 'db.sqlite'),
    filesDir: path.join(cwd, 'files'),
    autoImportAgentHub: false,
    staticWebDir: path.resolve('dist/web')
  });
  app.db.setSetting('duolabase', { enabled: false });
  const member = acpMember(script);
  app.db.upsertMember(member);
  const thread = app.threads.createThread({ title: '过程播报测试', activeOwnerMemberId: member.id, workspacePath: cwd });

  const events: Array<{ type: string; text?: string; count?: number }> = [];
  const unsub = app.threads.subscribe((ev) => {
    if (ev.threadId !== thread.id) return;
    const p = (ev.payload ?? {}) as { text?: unknown; toolTrace?: unknown[] };
    if (ev.type === 'thread.delta') events.push({ type: 'delta', text: String(p.text ?? '') });
    else if (ev.type === 'thread.tool') events.push({ type: 'tool', count: p.toolTrace?.length });
  });

  try {
    const { agentMessage } = await app.threads.sendUserMessage({ threadId: thread.id, body: '帮我跑下检查' });
    assert.equal(agentMessage.turnStatus, 'completed');
    assert.equal(agentMessage.body, '已完成检查：配置与测试全部通过。');
    assert.equal(agentMessage.toolTrace?.length, 2);
    assert.deepEqual(agentMessage.progressNotes, [
      { text: '先查看项目配置文件。', afterToolIndex: 0 },
      { text: '正在运行集成校验，马上给出结果。', afterToolIndex: 1 }
    ]);

    const firstToolIdx = events.findIndex((e) => e.type === 'tool');
    const firstDeltaIdx = events.findIndex((e) => e.type === 'delta' && e.text?.includes('先查看项目配置文件'));
    assert.ok(firstDeltaIdx !== -1 && firstDeltaIdx < firstToolIdx, 'Pre-tool narration delta must emit BEFORE first tool');
    assert.ok(events.some((e, i) => e.type === 'delta' && i > firstToolIdx && e.text?.includes('正在运行集成校验')));
    assert.ok(!events.some((e) => e.type === 'delta' && /<duolawork-/.test(e.text ?? '')), 'Live deltas must never leak protocol tags');
  } finally {
    unsub();
    await app.close();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('UI renders live mid-turn narration during running turn and interleaves progressNotes inside activity drawer once finished', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'dw-acp-ui-commentary-'));
  const script = path.join(cwd, 'agy');
  const gateFile = path.join(cwd, 'release.flag');
  await fs.writeFile(script, '#!' + process.execPath + '\n' + String.raw`
import fs from 'node:fs';
import readline from 'node:readline';
const gateFile = ${JSON.stringify(gateFile)};
const send = v => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...v }) + '\n');
const update = data => send({ method: 'session/update', params: { sessionId: 'sess-ui', update: data } });
const chunk = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const tool = (id, title, status, rawInput) => update({ sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update', toolCallId: id, title, status, rawInput });
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const ok = result => send({ id, result });
  if (method === 'initialize') ok({ agentCapabilities: { loadSession: true } });
  else if (method === 'session/new' || method === 'session/resume') ok({ sessionId: 'sess-ui', modes: { currentModeId: 'default', availableModes: [{ id: 'plan' }] } });
  else if (method === 'session/set_mode') ok({});
  else if (method === 'session/prompt') {
    const marker = /<duolawork-final:[a-f0-9-]+>/.exec(params.prompt[0].text)?.[0] ?? '';
    chunk('正在读取配置…');
    tool('t1', 'view_file', 'completed', { file_path: 'src/config.ts' });
    chunk('配置文件已查到，继续执行校验…');
    tool('t2', 'run_shell_command', 'in_progress', { command: 'npm test' });
    void new Promise(resolve => {
      const iv = setInterval(() => {
        if (fs.existsSync(gateFile)) { clearInterval(iv); resolve(); }
      }, 25);
    }).then(() => {
      tool('t2', 'run_shell_command', 'completed', { command: 'npm test' });
      chunk('\n' + marker + '\n校验通过，结论已生成。');
      ok({ stopReason: 'end_turn', usage: { modelRequests: 1, inputTokens: 10, outputTokens: 10 } });
    });
  }
}
`, { mode: 0o700 });

  const app = new DuolaWorkApp({
    dbPath: path.join(cwd, 'db.sqlite'),
    filesDir: path.join(cwd, 'files'),
    autoImportAgentHub: false,
    staticWebDir: path.resolve('dist/web')
  });
  app.db.setSetting('duolabase', { enabled: false });
  const member = acpMember(script);
  app.db.upsertMember(member);
  const thread = app.threads.createThread({ title: '播报 UI 验证', activeOwnerMemberId: member.id, workspacePath: cwd });
  const { url } = await app.listen(0, '127.0.0.1');
  const browser = await chromium.launch({ channel: process.env.DUOLAWORK_TEST_BROWSER || 'chromium' });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(`${url}/?thread=${thread.id}`, { waitUntil: 'networkidle' });

    const composer = page.locator('.chat-composer textarea');
    await composer.fill('开始校验');
    await composer.press('Enter');

    const agentMsg = page.locator('.chat-message:not(.owner-message)').last();
    await agentMsg.locator('.message-markdown').getByText(/正在读取配置…/).waitFor({ state: 'visible', timeout: 8000 });
    await agentMsg.locator('.message-markdown').getByText(/配置文件已查到，继续执行校验…/).waitFor({ state: 'visible', timeout: 8000 });

    // Release final answer
    await fs.writeFile(gateFile, 'go');
    await agentMsg.locator('.message-markdown').getByText('校验通过，结论已生成。', { exact: true }).waitFor({ state: 'visible', timeout: 8000 });
    assert.equal(await agentMsg.locator('.message-markdown').getByText(/正在读取配置/).count(), 0,
      'Completed message body must remain clean without mid-turn narration');

    const summaryBtn = agentMsg.locator('.turn-tool-summary');
    await summaryBtn.getByText('已执行 2 项操作', { exact: true }).waitFor({ state: 'visible' });
    await summaryBtn.getByText(/2 条播报/).waitFor({ state: 'visible' });
    await summaryBtn.click();

    const listClasses = await agentMsg.locator('.turn-tool-list > *').evaluateAll(els =>
      els.map(el => el.classList.contains('turn-progress-note') ? 'note' : el.classList.contains('turn-tool-item') ? 'tool' : 'other')
    );
    assert.deepEqual(listClasses, ['note', 'tool', 'note', 'tool']);
    const noteTexts = await agentMsg.locator('.turn-tool-list .turn-progress-note').allTextContents();
    assert.deepEqual(noteTexts, ['正在读取配置…', '配置文件已查到，继续执行校验…']);

    // Check dark mode + 390px mobile zero overflow
    await page.locator('.comm-theme-toggle').click();
    await page.locator('html.dark').waitFor({ state: 'attached' });
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2);
    assert.ok(overflow, '390px mobile drawer with interleaved notes must not overflow');
  } finally {
    await fs.writeFile(gateFile, 'go').catch(() => {});
    await browser.close();
    await app.close();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
