/** Explicit real-driver acceptance in disposable DB/workspaces, never a MockDriver proof. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DuolaWorkApp } from '../src/server/app.js';
if (!process.argv.includes('--live')) throw new Error('Pass --live for real runtime acceptance');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-brief-live-')));
const evidence = path.resolve('evidence/workmate-enrichment'); fs.mkdirSync(evidence, { recursive: true });
const protectedFiles = ['config.json', 'vault.enc', 'vault-key.oscrypt', 'browser-profiles.json', 'agent-connections.json', 'native-coding.json'];
const hashes = () => Object.fromEntries(protectedFiles.flatMap(name => { const p = path.join(os.homedir(), '.config/agent-hub', name); return fs.existsSync(p) ? [[name, createHash('sha256').update(fs.readFileSync(p)).digest('hex')]] : []; }));
const before = hashes();
const app = new DuolaWorkApp({ dbPath: path.join(temp, 'live.sqlite'), filesDir: path.join(temp, 'files'), autoImportAgentHub: true });
const useGemini = process.argv.includes('--gemini');
const member = app.db.listMembers().find(m => m.driverKind === (useGemini ? 'acp-stdio' : 'codex-app-server') && m.status === 'ready');
assert.ok(member, 'A real ready local coding driver is required');
const report: Record<string, unknown> = { startedAt: new Date().toISOString(), driver: member.driverKind, scope: 'isolated real-driver sample workflows, not existing user production tasks', cases: [] };
const cases = report.cases as any[];
const multiOnly = process.argv.includes('--multi-only');
function make(name: string) {
  const workspace = path.join(temp, name); fs.mkdirSync(workspace);
  execFileSync('git', ['init'], { cwd: workspace, stdio: 'pipe' });
  const main = app.threads.createThread({ title: name, activeOwnerMemberId: member!.id, workspacePath: workspace, permissionMode: 'full_access' });
  return { workspace, main };
}
async function send(threadId: string, body: string) {
  const sent = await app.threads.sendUserMessage({ threadId, body });
  assert.equal(sent.agentMessage.turnStatus, 'completed', sent.agentMessage.body);
  return sent.agentMessage;
}
try {
  await app.listen(0, '127.0.0.1');
  if (!multiOnly) {
  const engineering = make('engineering');
  const worker = app.workmates.create(engineering.main.id, { title: '实现', memberId: member.id }).thread;
  app.workmates.briefs.update(engineering.main.id, { goal: '交付可执行的金额合计模块', constraints: ['金额按分加总，返回元，避免浮点误差'], assignments: [{ threadId: worker.id, roleTag: '执行', focus: '写模块' }, { threadId: engineering.main.id, roleTag: '复核', focus: '核对边界与结果' }] });
  await send(worker.id, '实现本协作卡的金额模块。在当前工作目录写 total.mjs，导出 total(cents) 接受整数分数组并返回元数值。写好后简短报告路径，不要改其他目录。');
  assert.ok(fs.existsSync(path.join(engineering.workspace, 'total.mjs')));
  const actual = execFileSync(process.execPath, ['--input-type=module', '-e', "import {total} from './total.mjs'; if(total([17,29,100])!==1.46||total([])!==0) throw Error('wrong'); console.log('passed')"], { cwd: engineering.workspace, encoding: 'utf8' });
  const review = await send(engineering.main.id, '读取实现成员产物 total.mjs，核对它是否符合共享约束，给出简短结论与路径。不要修改文件。');
  cases.push({ name: 'engineering', passed: true, executableCheck: actual.trim(), review: review.body.slice(0, 1000) }); console.log('real engineering passed');

  const doc = make('document'); fs.writeFileSync(path.join(doc.workspace, 'sources.csv'), '渠道,线索数,付费数\nA,40,8\nB,60,9\n');
  const analyst = app.workmates.create(doc.main.id, { title: '资料整理', memberId: member.id }).thread;
  app.workmates.briefs.update(doc.main.id, { goal: '整理渠道转化对比文档', constraints: ['仅引用 sources.csv，明确样本局限，不能推断因果'], deliverables: ['comparison.md'] });
  await send(analyst.id, '根据当前目录 sources.csv，生成 comparison.md：两渠道的样本数、付费数、转化率表格，以及局限。使用协作卡约束，不用外部检索。完成后简短报告。');
  const content = fs.readFileSync(path.join(doc.workspace, 'comparison.md'), 'utf8'); assert.match(content, /20/); assert.match(content, /15/); assert.match(content, /sources\.csv/);
  const docReview = await send(doc.main.id, '对照 sources.csv 与 comparison.md，检查数字和是否越过样本证据。简短报告核对结果。');
  cases.push({ name: 'source-table-document', passed: true, fileSha256: createHash('sha256').update(content).digest('hex'), review: docReview.body.slice(0, 1000) }); console.log('real document passed');
  }

  const multi = make('two-mates');
  const a = app.workmates.create(multi.main.id, { title: 'A', memberId: member.id }).thread;
  const b = app.workmates.create(multi.main.id, { title: 'B', memberId: member.id }).thread;
  app.workmates.briefs.update(multi.main.id, { goal: '共同交付两份独立清单', constraints: ['只写当前工作目录'], assignments: [{ threadId: multi.main.id, roleTag: '统筹', focus: '整合' }, { threadId: a.id, roleTag: '执行', focus: 'a.md' }, { threadId: b.id, roleTag: '执行', focus: 'b.md' }] });
  const pa = send(a.id, '在当前目录创建 a.md，列出上线前应检查的三项，简短即可。');
  const pb = send(b.id, '在当前目录创建 b.md，列出上线后应观察的三项，简短即可。');
  await delay(500);
  app.workmates.briefs.update(a.id, { constraints: ['两份清单都需要说明检查依据'], assignments: [{ threadId: a.id, roleTag: '统筹', focus: '说明后续整合方式' }, { threadId: multi.main.id, roleTag: '整合', focus: '核对清单' }] });
  await Promise.all([pa, pb]);
  assert.ok(fs.existsSync(path.join(multi.workspace, 'a.md')) && fs.existsSync(path.join(multi.workspace, 'b.md')));
  const changed = await send(multi.main.id, '根据当前共享协作卡，说明现在谁统筹、谁整合，以及新增的检查依据要求。核对 a.md 与 b.md，只报告缺项和下一步，不必改文件。');
  assert.match(changed.body, /依据/);
  // Close the business loop after the reviewer catches missing evidence; do not call a plan a delivery.
  await Promise.all([
    send(a.id, '主会话已发现 a.md 缺少检查依据。请给其中每项补充具体的验证动作或记录来源，明确写“检查依据”，保存原文件。不要改 b.md。'),
    send(b.id, '主会话已发现 b.md 缺少检查依据。请给其中每项补充具体的验证动作或数据来源，明确写“检查依据”，保存原文件。不要改 a.md。')
  ]);
  for (const name of ['a.md', 'b.md']) assert.match(fs.readFileSync(path.join(multi.workspace, name), 'utf8'), /检查依据/);
  const finalReview = await send(multi.main.id, '再次读取实际 a.md 与 b.md，对照共享协作卡检查是否每项都有检查依据。简短说明现在是否满足本轮文档交付要求，区分清单内容通过与真实上线验证尚未发生。');
  fs.mkdirSync(path.join(evidence, 'two-mates-artifacts'), { recursive: true });
  for (const name of ['a.md', 'b.md']) fs.copyFileSync(path.join(multi.workspace, name), path.join(evidence, 'two-mates-artifacts', name));
  cases.push({ name: 'two-mates-reverse-roles-and-change', passed: true, initialReview: changed.body.slice(0, 1500), review: finalReview.body.slice(0, 1500), artifactsIncludeEvidence: true, assignments: app.workmates.briefView(multi.main.id).briefs[0].assignments }); console.log('real multi-mate passed');

  // Real workmate_watch(review: true) + Chinese untracked deliverable + soft-stale re-review loop.
  const watched = make('watched-review');
  const reviewer = app.workmates.create(watched.main.id, { title: '独立验收', memberId: member.id }).thread;
  app.workmates.briefs.update(watched.main.id, { goal: '验收中文清单并在改动后复核', constraints: ['保留检查清单.md'] });
  const deliverableMsg = await send(watched.main.id, '在当前工作目录写一个 检查清单.md，包含一行“初版清单：已校验”，写好后简短回复路径，不要改其他目录。');
  assert.ok(fs.existsSync(path.join(watched.workspace, '检查清单.md')));
  app.workmates.watch({ observerThreadId: reviewer.id, targetMessageId: deliverableMsg.id, review: true, instructions: '只读核对 检查清单.md 内容与 Git 状态。' });
  const waitUntil = async (fn: () => void, ms = 120_000) => {
    const start = Date.now(); let last: unknown;
    while (Date.now() - start < ms) { try { fn(); return; } catch (e) { last = e; await delay(400); } }
    throw last;
  };
  await waitUntil(() => {
    const notes = app.workmates.briefView(watched.main.id).notes;
    assert.ok(notes.some(n => n.kind === 'review'));
  });
  const reviewerPrompts = app.threads.listMessages(reviewer.id).filter(m => m.authorKind === 'user').map(m => m.body).join('\n');
  assert.equal(reviewerPrompts.includes('[review_snapshot]'), false);
  const firstReview = app.workmates.briefView(watched.main.id).notes.find(n => n.kind === 'review')!;
  assert.equal(firstReview.stale, false);
  await delay(760);
  fs.writeFileSync(path.join(watched.workspace, '检查清单.md'), '修改版清单：新增一条人工修订\n');
  const staleReview = app.workmates.briefView(watched.main.id).notes.find(n => n.id === firstReview.id)!;
  assert.equal(staleReview.stale, true);
  app.workmates.reviewAgain(watched.main.id, String(staleReview.details.flowId));
  await waitUntil(() => {
    const reviews = app.workmates.briefView(watched.main.id).notes.filter(n => n.kind === 'review');
    assert.ok(reviews.length >= 2);
  });
  cases.push({ name: 'real-watch-chinese-stale-rereview', passed: true, firstReviewStaleAfterEdit: staleReview.stale, reviewCount: app.workmates.briefView(watched.main.id).notes.filter(n => n.kind === 'review').length });
  console.log('real watch stale re-review passed');

  report.passed = true;
} catch (e) { report.passed = false; report.error = (e as Error).message; throw e; }
finally {
  report.finishedAt = new Date().toISOString(); report.protectedFilesUnchanged = JSON.stringify(before) === JSON.stringify(hashes());
  report.turns = app.registry.mockDriver.recordedPrompts.length === 0 ? app.db.sqlite.prepare('SELECT status, COUNT(*) AS count FROM v2_dispatch_attempts GROUP BY status').all() : 'UNEXPECTED_MOCK';
  fs.writeFileSync(path.join(evidence, useGemini ? 'live-gemini-multi-report.json' : multiOnly ? 'live-multi-report.json' : 'live-report.json'), JSON.stringify(report, null, 2));
  await app.close();
  fs.rmSync(temp, { recursive: true, force: true });
  assert.equal(report.protectedFilesUnchanged, true);
}
