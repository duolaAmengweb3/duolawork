import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import type { WorkspaceFileEntry } from '../shared/types.js';

function isWithinRoot(root: string, directory: string) {
  const relative = path.relative(root, directory);
  return !path.isAbsolute(relative) && !relative.split(path.sep).some(part => part.startsWith('.'));
}

export async function listNodeWorkspaceDirectory(configuredRoots: string[], requested: string) {
  const roots = new Set<string>();
  const aliases = configuredRoots.filter(root => path.isAbsolute(root)).map(root => path.resolve(root));
  for (const root of aliases) {
    const canonical = await fs.realpath(root).catch(() => null);
    if (!canonical || !(await fs.stat(canonical).catch(() => null))?.isDirectory()) continue;
    const accessible = await fs.access(canonical, constants.R_OK | constants.X_OK).then(() => true, () => false);
    if (accessible) roots.add(canonical);
  }
  const defaultRoot = roots.values().next().value;
  if (!defaultRoot) throw new Error('执行节点没有可访问的项目根目录');
  if (requested && !path.isAbsolute(requested)) throw new Error('请选择执行节点上的绝对目录');
  if (requested && ![...roots, ...aliases].some(root => isWithinRoot(root, path.resolve(requested)))) {
    throw new Error('此目录不在执行节点开放的范围内');
  }

  const directory = requested ? await fs.realpath(requested) : defaultRoot;
  const workspaceRoot = [...roots].filter(root => isWithinRoot(root, directory)).sort((a, b) => b.length - a.length)[0];
  if (!workspaceRoot) throw new Error('此目录不在执行节点开放的范围内');
  const dirents = (await fs.readdir(directory, { withFileTypes: true }))
    .filter(entry => !entry.name.startsWith('.') && entry.name !== 'node_modules' && (entry.isDirectory() || entry.isFile()))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, undefined, { numeric: true }))
    .slice(0, 200);
  const entries = await Promise.all(dirents.map(async (entry): Promise<WorkspaceFileEntry | null> => {
    const stats = await fs.lstat(path.join(directory, entry.name)).catch(() => null);
    if (!stats || !(stats.isDirectory() || stats.isFile())) return null;
    return {
      name: entry.name,
      relPath: entry.name,
      kind: stats.isDirectory() ? 'dir' : 'file',
      sizeBytes: stats.isDirectory() ? 0 : stats.size,
      updatedAt: stats.mtime.toISOString()
    };
  }));
  return { root: directory, workspaceRoot, workspaceRoots: [...roots], entries: entries.filter(entry => entry !== null) };
}
