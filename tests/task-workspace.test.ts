import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DuolaWorkApp } from '../src/server/app.js';

for (const scenario of ['plain-main', 'plain-mate', 'independent-mate', 'git-main', 'git-mate', 'worktree', 'unbound'] as const) {
  test(`Task reads project input, writes its result and delivers it to the originating conversation (${scenario})`, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-task-workspace-')));
    const project = path.join(root, 'project');
    const independent = path.join(root, 'independent');
    for (const [directory, value] of [[project, 'PROJECT'], [independent, 'INDEPENDENT']]) {
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'input.txt'), value);
    }
    if (scenario.startsWith('git-') || scenario === 'worktree') {
      for (const args of [['init', '-q', project], ['-C', project, 'add', '.'],
        ['-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'input']]) {
        execFileSync('git', args);
      }
    }
    const app = new DuolaWorkApp({ dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'),
      worktreesRoot: path.join(root, 'worktrees'), autoImportAgentHub: false, enableRemoteAccess: false });
    let executedCwd: string | undefined;
    try {
      app.db.upsertMember({ id: 'worker', name: 'Worker', platformId: 'fixture', driverKind: 'mock', location: 'local', config: {},
        status: 'ready', statusMessage: '', capabilities: {
          supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 2
        } });
      const main = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'worker', workspacePath: project });
      const source = scenario.includes('mate') ? app.workmates.create(main.id, { memberId: 'worker', title: 'Mate' }).thread : main;
      if (scenario === 'independent-mate') app.db.workspaces.set(source.id, 'local', 'bound', independent);
      if (scenario === 'unbound') app.db.workspaces.set(source.id, 'local', 'unbound', null);
      const expected = (scenario === 'unbound' ? 'SCRATCH' : scenario === 'independent-mate' ? 'INDEPENDENT' : 'PROJECT') + ':checked';
      let savedId = '';
      app.registry.mockDriver.handlers.set('worker', async input => {
        executedCwd = input.cwd;
        // The input exists only in the project; the execution directory must actually expose it.
        const value = scenario === 'unbound' ? 'SCRATCH' : fs.readFileSync(path.join(input.cwd, 'input.txt'), 'utf8');
        fs.mkdirSync(input.cwd, { recursive: true });
        const output = value + ':checked';
        fs.writeFileSync(path.join(input.cwd, 'result.txt'), output);
        const saved = await input.onToolCall!('space_save_file', { name: 'result.txt', content: output }) as { id: string };
        savedId = saved.id;
        return { text: output };
      });
      const { task, initialRun } = app.tasks.createOrUpdateTask({ sourceThreadId: source.id, leadMemberId: 'worker', title: 'Process input',
        spec: { goal: 'Read input.txt and deliver result.txt', steps: [{ useWorktree: scenario === 'worktree',
          outcome: { kind: 'material', materialKind: 'file', name: 'result.txt', expectedText: expected } }] } });
      const done = await app.tasks.driveRun(initialRun!.id);
      assert.equal(done.status, 'completed', done.summary ?? undefined);
      assert.equal(done.deliveryStage, 'delivered');
      assert.equal(fs.readFileSync(path.join(executedCwd!, 'result.txt'), 'utf8'), expected);
      assert.equal(fs.readFileSync(app.space.getFileWithPath(savedId)!.absPath, 'utf8'), expected);
      const cards = app.threads.listMessages(source.id).filter(message => message.taskCard?.runId === done.id && message.taskCard.kind === 'delivered');
      assert.equal(cards.length, 1);
      assert.equal(cards[0].taskCard?.material?.id, savedId);
      assert.equal(app.tasks.listRuns(task.id)[0].progress?.[0].confirmation, 'verified');
      if (source.id !== main.id) assert.equal(app.threads.listMessages(main.id).filter(message => message.taskCard?.runId === done.id).length, 0);
      if (scenario === 'worktree') {
        assert.notEqual(executedCwd, project);
        assert.equal(fs.existsSync(path.join(project, 'result.txt')), false);
        assert.equal(fs.readFileSync(path.join(done.integrationWorktreePath!, 'result.txt'), 'utf8'), expected);
      } else if (scenario === 'unbound') {
        assert.notEqual(executedCwd, project);
        assert.equal(fs.existsSync(path.join(project, 'result.txt')), false);
      } else {
        assert.equal(executedCwd, scenario === 'independent-mate' ? independent : project);
      }
      assert.equal(fs.readFileSync(path.join(project, 'input.txt'), 'utf8'), 'PROJECT');
      assert.equal(app.db.sqlite.prepare("SELECT count(*) n FROM v2_settings WHERE key LIKE 'workmate.stage:%'").get()!.n, 0);
    } finally {
      await app.close();
      if (executedCwd?.startsWith(path.join(os.tmpdir(), 'duolawork-v2-steps') + path.sep)) {
        fs.rmSync(path.dirname(executedCwd), { recursive: true, force: true });
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const problem of ['missing-directory', 'different-host'] as const) {
  test(`Task does not dispatch into an unavailable bound workspace (${problem})`, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dw-task-unavailable-')));
    const project = path.join(root, 'project');fs.mkdirSync(project);
    const app = new DuolaWorkApp({ dbPath: path.join(root, 'db'), filesDir: path.join(root, 'files'),
      autoImportAgentHub: false, enableRemoteAccess: false });
    try {
      app.db.upsertMember({ id: 'worker', name: 'Worker', platformId: 'fixture', driverKind: 'mock', location: 'local', config: {},
        status: 'ready', statusMessage: '', capabilities: {
          supportsIsolatedSessions: true, supportsSessionResume: true, supportsCancel: true, maxConcurrentRuns: 1
        } });
      const thread = app.threads.createThread({ title: 'Main', activeOwnerMemberId: 'worker', workspacePath: project });
      let calls = 0;
      app.registry.mockDriver.handlers.set('worker', async () => { calls++; return { text: 'must not run' }; });
      const { initialRun } = app.tasks.createOrUpdateTask({ sourceThreadId: thread.id, leadMemberId: 'worker', title: 'Bound task',
        spec: { workspaceHostKey: problem === 'different-host' ? 'another-node' : 'local', goal: 'Read project files' } });
      if (problem === 'missing-directory') fs.rmdirSync(project);
      const done = await app.tasks.driveRun(initialRun!.id);
      assert.equal(done.status, 'waiting_user');
      assert.equal(calls, 0);
      assert.equal(app.tasks.listSteps(done.id)[0].status, 'pending');
    } finally {
      await app.close();fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
