import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { isPathWithinRoot as contains } from '../node-runner/workspace-policy.js';

export async function listLocalWorkspaceDirectories(requested: string | null, bound: string | null, extraRoots: string[] = []) {
  const home = await fs.realpath(os.homedir());
  const tempRoot = await fs.realpath(os.tmpdir()).catch(() => null);
  const resolved = bound && path.isAbsolute(bound) ? await fs.realpath(bound).catch(() => null) : null;
  const current = resolved && (await fs.stat(resolved).catch(() => null))?.isDirectory() ? resolved : null;
  const externalRoot =
    current &&
    !contains(home, current) &&
    (!current.startsWith(home + path.sep) || (tempRoot !== null && contains(tempRoot, current)))
      ? current
      : null;
  const initial = current && (contains(home, current) || externalRoot) ? current : home;
  const target = requested === null ? initial : requested;
  if (!path.isAbsolute(target)) throw new Error('请选择电脑上的绝对目录');

  const canonical = await fs.realpath(target);
  const selectedRoot = [...extraRoots].sort((a, b) => b.length - a.length).find(candidate => contains(candidate, canonical));
  const root = selectedRoot ?? (contains(home, canonical) ? home : externalRoot);
  if (!root || !contains(root, canonical)) throw new Error('此目录不在可选范围内');
  const entries = (await fs.readdir(canonical, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map(entry => ({ name: entry.name, path: path.join(canonical, entry.name) }));
  return { path: canonical, home: root, roots: [...new Set([home, ...extraRoots, ...(externalRoot ? [externalRoot] : [])])], parent: canonical === root ? null : path.dirname(canonical), entries };
}
