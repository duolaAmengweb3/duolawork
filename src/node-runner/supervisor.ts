import { fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_BOOT_WINDOW_MS, validNodeBundle, type NodeUpgrade } from './updater.js';

type Report = { state: 'succeeded' | 'rolled_back' | 'failed'; targetCommit: string };
type Pointer = { active: string; previous?: string; report?: Report };

// The stable pointer changes only after the probation window. A supervisor crash during
// probation therefore starts the last known working version on the next service launch.
export function supervise(root: string, initial: string, args: string[], windowMs = NODE_BOOT_WINDOW_MS) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const pointer = join(root, 'current.json');
  const readPointer = (): Pointer => {
    try {
      const current = JSON.parse(readFileSync(pointer, 'utf8')) as Pointer;
      if (current.active && existsSync(current.active)) return current;
    } catch { /* First start or invalid pointer: use the installed baseline. */ }
    return { active: initial };
  };
  const save = (next: Pointer) => {
    writeFileSync(pointer + '.tmp', JSON.stringify(next), { mode: 0o600, flush: true });
    renameSync(pointer + '.tmp', pointer);
    current = next;
  };
  let current = readPointer();
  let child: ChildProcess | null = null;
  let shutdown = false;
  let respawn: ReturnType<typeof setTimeout> | null = null;
  let requested: NodeUpgrade | null = null;
  const injectReport = (report?: Report) => JSON.stringify(report ?? null);

  function launch(candidate?: NodeUpgrade) {
    if (shutdown) return;
    const bundle = candidate ? join(root, 'releases', candidate.expectedSha256, 'index.mjs') : current.active;
    const proc = fork(bundle, args, {
      execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, DUOLAWORK_UPGRADE_ROOT: root, DUOLAWORK_UPGRADE_PROBATION: candidate ? '1' : '',
        DUOLAWORK_UPGRADE_REPORT: injectReport(current.report) }
    });
    child = proc;
    let welcomed = false;
    let accepted = false;
    let exitDeadline: ReturnType<typeof setTimeout> | null = null;
    const timer = candidate ? setTimeout(() => {
      if (!welcomed || proc.exitCode !== null || !proc.connected) return void proc.kill('SIGKILL');
      try {
        save({ active: bundle, previous: current.active, report: { state: 'succeeded', targetCommit: candidate.targetCommit } });
        accepted = true;
        proc.send({ type: 'upgrade.accept', report: current.report }, () => {});
      } catch {
        proc.kill('SIGKILL');
      }
    }, windowMs) : null;

    proc.on('message', raw => {
      const msg = raw as { type?: string; package?: NodeUpgrade; targetCommit?: string };
      if (msg.type === 'upgrade.welcome') welcomed = !candidate || msg.targetCommit === candidate.targetCommit;
      if (msg.type === 'upgrade.disconnected') welcomed = false;
      if (msg.type === 'upgrade.ack' && current.report?.targetCommit === msg.targetCommit) {
        try { save({ ...current, report: undefined }); } catch { /* The next heartbeat can safely repeat the receipt. */ }
      }
      if (msg.type !== 'upgrade.stage' || (candidate && !accepted) || requested || shutdown || !msg.package || !validNodeBundle(msg.package)) return;
      const next = msg.package;
      try {
        const bytes = readFileSync(join(root, 'releases', next.expectedSha256, 'index.mjs'));
        if (bytes.length !== next.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== next.expectedSha256) throw new Error();
        // Keep the previous path stable, including across a service restart during probation.
        save({ ...current, report: { state: 'rolled_back', targetCommit: next.targetCommit } });
        requested = next;
        proc.send({ type: 'upgrade.stop' }, () => {});
        exitDeadline = setTimeout(() => proc.kill('SIGKILL'), 8_000);
      } catch {
        proc.send({ type: 'upgrade.reject', report: { state: 'failed', targetCommit: next.targetCommit } }, () => {});
      }
    });
    proc.on('error', () => { /* An exit/close will trigger rollback or retry. */ });
    proc.once('close', () => {
      if (timer) clearTimeout(timer);
      if (exitDeadline) clearTimeout(exitDeadline);
      if (child === proc) child = null;
      if (shutdown) return;
      const next = requested;
      requested = null;
      if (next) launch(next);
      else if (candidate && !accepted) launch();
      else respawn = setTimeout(() => launch(), 1000);
    });
  }

  launch();
  return () => {
    shutdown = true;
    if (respawn) clearTimeout(respawn);
    child?.kill('SIGTERM');
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const configArg = args.indexOf('--config');
  if (configArg < 0 || !args[configArg + 1]) throw new Error('Usage: node supervisor.mjs --config PATH');
  const config = resolve(args[configArg + 1]);
  args[configArg + 1] = config;
  const entry = join(dirname(fileURLToPath(import.meta.url)), 'index.mjs');
  const stop = supervise(join(dirname(config), 'node-upgrades'), entry, args);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
