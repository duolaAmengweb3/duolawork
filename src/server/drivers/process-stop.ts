import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export async function stopProcessGroup(child: ChildProcess): Promise<boolean> {
  const pid = child.pid;
  if (!pid) return child.exitCode !== null || child.signalCode !== null;
  if (process.platform === 'win32') {
    child.kill('SIGTERM');
    return false;
  }
  const gone = (signal: NodeJS.Signals | 0) => {
    try {
      process.kill(-pid, signal);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  };
  if (gone('SIGTERM')) return true;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (signal === 'SIGKILL' && gone(signal)) return true;
    const until = Date.now() + 1200;
    while (Date.now() < until) {
      if (gone(0)) return true;
      await delay(40);
    }
  }
  return gone(0);
}
