import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { redactSecrets } from './drivers/types.js';

export type WorkMateEvidence = { available: boolean; status: string; diffStat: string; excerpt: string;
  files: Array<{ path: string; sha256?: string; size?: number; modifiedAt?: number }>; digest: string; truncated: boolean };
const cache = new Map<string, { at: number; value: WorkMateEvidence }>();
const secretPath = /(?:^|\/)(?:\.env(?:\.|$)|.*(?:credentials|vault|cookie|secret|private[-_]?key|auth\.json).*)|\.(?:pem|p12|pfx|key)$/i;
/** Read-only, bounded best-effort evidence. Errors never stop a turn or a review. */
export function workMateEvidence(root: string | null): WorkMateEvidence {
  const empty = { available: false, status: '当前工作区无法取得 Git 摘要，可按需读取协作资料。', diffStat: '', excerpt: '', files: [], digest: '', truncated: false };
  if (!root) return empty;
  try { root = fs.realpathSync(root); } catch { return empty; }
  const previous = cache.get(root);
  if (previous && Date.now() - previous.at < 750) return previous.value;
  const started = Date.now();
  const git = (...args: string[]) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args], {
    cwd: root, encoding: 'utf8', timeout: Math.max(20, 350 - (Date.now() - started)), maxBuffer: 512 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    let head = '';
    try { head = git('rev-parse', '--verify', 'HEAD').trim(); } catch { head = ''; }
    const status = git('status', '--porcelain=v1', '--untracked-files=all');
    const untracked = git('status', '--porcelain=v1', '-z', '--untracked-files=all')
      .split('\0').filter(line => line.startsWith('?? ')).map(line => line.slice(3));
    const names = (head ? git('diff', '--name-only', '-z', 'HEAD') : git('diff', '--cached', '--name-only', '-z'))
      .split('\0').filter(Boolean);
    const safeNames = [...new Set([...names, ...untracked])].filter(name => !secretPath.test(name) && !name.endsWith('/'));
    const files: WorkMateEvidence['files'] = [];
    for (const name of safeNames.slice(0, 1000)) {
      const target = path.resolve(root, name), relative = path.relative(root, target);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      try {
        const stat = fs.lstatSync(target);
        if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(target) !== target) continue;
        files.push({ path: name, size: stat.size, modifiedAt: stat.mtimeMs,
          ...(files.length < 30 && stat.size <= 512 * 1024 && Date.now() - started < 300 ? { sha256: createHash('sha256').update(fs.readFileSync(target)).digest('hex') } : {}) });
      } catch { files.push({ path: name }); }
    }
    const diffStat = head ? git('diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD')
      : git('diff', '--no-ext-diff', '--no-textconv', '--stat', '--cached');
    let excerpt = '';
    if (safeNames.length && Date.now() - started < 300) {
      try { excerpt = head ? git('diff', '--no-ext-diff', '--no-textconv', '--unified=2', 'HEAD', '--', ...safeNames.slice(0, 5))
        : git('diff', '--no-ext-diff', '--no-textconv', '--unified=2', '--cached', '--', ...safeNames.slice(0, 5)); } catch { /* Optional excerpt. */ }
    }
    const digest = createHash('sha256').update(JSON.stringify([head || 'UNBORN', status, diffStat, files])).digest('hex');
    const value = { available: true, status: redactSecrets(status).slice(0, 4000), diffStat: redactSecrets(diffStat).slice(0, 4000),
      excerpt: redactSecrets(excerpt).slice(0, 5000), files: files.slice(0, 30), digest, truncated: safeNames.length > 30 || excerpt.length > 5000 || status.length > 4000 };
    cache.set(root, { at: Date.now(), value });
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
    return value;
  } catch { cache.set(root, { at: Date.now(), value: empty }); return empty; }
}
