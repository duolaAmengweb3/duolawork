import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DuolaWorkDatabase } from './db.js';

const maxFileBytes = 512 * 1024;
const IGNORED_STAGE_DIRS = new Set([
  'node_modules', '.deriveddata', 'deriveddata', 'pods', '.gradle',
  '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.wrangler', '.cache'
]);
export interface StageLimits {
  maxFiles: number;
  maxTotalBytes: number;
  maxSingleFileBytes: number;
}
export const DEFAULT_STAGE_LIMITS: StageLimits = {
  maxFiles: 4_000,
  maxTotalBytes: 256 * 1024 * 1024,
  maxSingleFileBytes: 64 * 1024 * 1024
};
const yieldEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));
const textExtensions = new Set(['.md', '.csv', '.tsv', '.json', '.txt', '.js', '.ts', '.py', '.sh', '.html', '.css', '.yaml', '.yml', '.sql']);
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function workspaceFile(workspace: string, relativePath: string) {
  const root = fs.realpathSync(workspace);
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (!relativePath || path.isAbsolute(relativePath) || !relative || relative === '..' || relative.startsWith('..' + path.sep) ||
      relative.split(path.sep).some(part => part.startsWith('.') || part === 'node_modules') ||
      !textExtensions.has(path.extname(target).toLowerCase())) {
    throw new Error('请选择共享工作目录内的文本文件');
  }
  if (fs.realpathSync(path.dirname(target)) !== path.dirname(target)) {
    throw new Error('共享文件路径不能经过符号链接');
  }
  return target;
}

function readText(target: string) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > maxFileBytes) throw new Error('共享文件必须是 512 KiB 以内的普通文本文件');
  const bytes = fs.readFileSync(target, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
  return { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes), sha256: digest(bytes), mode: stat.mode & 0o777 };
}

export function readWorkMateFile(workspace: string, relativePath: string) {
  const current = readText(workspaceFile(workspace, relativePath));
  return { path: relativePath, content: current?.content ?? null, baseSha256: current?.sha256 ?? null };
}

export function recordWorkMateFileChange(db: DuolaWorkDatabase, workspace: string, originalPath: string,
  copy: { path: string; conflict: boolean; baseSha256: string }) {
  const root = fs.realpathSync(workspace);
  const now = new Date().toISOString();
  db.sqlite.prepare(`
    INSERT INTO v2_workmate_file_changes (workspace, path, sha256, changed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(workspace, path) DO UPDATE SET sha256 = excluded.sha256, changed_at = excluded.changed_at
    WHERE sha256 <> excluded.sha256
  `).run(root, copy.path, copy.baseSha256, now);
  if (!copy.conflict) return;
  db.sqlite.prepare(`
    INSERT OR IGNORE INTO v2_workmate_conflicts (workspace, path, original_path, created_at) VALUES (?, ?, ?, ?)
  `).run(root, copy.path, originalPath, now);
}

export function listWorkMateFileChanges(db: DuolaWorkDatabase, workspace: string | null) {
  if (!workspace || !fs.existsSync(workspace)) return [];
  return db.sqlite.prepare(`
    SELECT path, sha256 FROM v2_workmate_file_changes WHERE workspace = ? ORDER BY changed_at DESC LIMIT 10
  `).all(fs.realpathSync(workspace));
}

export function listWorkMateConflicts(db: DuolaWorkDatabase, workspace: string | null) {
  if (!workspace || !fs.existsSync(workspace)) return [];
  return db.sqlite.prepare(`
    SELECT path, original_path AS originalPath FROM v2_workmate_conflicts
    WHERE workspace = ? ORDER BY created_at DESC LIMIT 25
  `).all(fs.realpathSync(workspace)) as Array<{ path: string; originalPath: string }>;
}

export function resolveWorkMateConflict(db: DuolaWorkDatabase, workspace: string, conflictPath: string, originalPath: string) {
  db.sqlite.prepare('DELETE FROM v2_workmate_conflicts WHERE workspace = ? AND path = ? AND original_path = ?')
    .run(fs.realpathSync(workspace), conflictPath, originalPath);
}

// All managed writes are synchronous in the workbench server. Each write checks the
// version it was based on and stages complete bytes before publishing to the shared path.
export function writeWorkMateFile(workspace: string, relativePath: string, baseSha256: string | null, content: string, writer: string, identity?: string) {
  if (Buffer.byteLength(content) > maxFileBytes) throw new Error('共享文件超过 512 KiB');
  const target = workspaceFile(workspace, relativePath);
  const before = readText(target);
  const desired = digest(content);
  if (before?.sha256 === desired) return { path: relativePath, baseSha256: desired, conflict: false };
  const temporary = path.join(path.dirname(target), '.workmate-' + randomUUID());
  fs.writeFileSync(temporary, content, { flag: 'wx', mode: before?.mode ?? 0o600 });
  const preserve = () => {
    const { dir, name, ext } = path.parse(target);
    const label = writer.replace(/[^\p{L}\p{N}_-]/gu, '-').slice(0, 24) || 'mate';
    let conflict = path.join(dir, `${name}.conflict-${label}-${identity ?? randomUUID().slice(0, 8)}${ext}`);
    if (identity) {
      try {
        const preserved = readText(conflict);
        if (preserved?.sha256 === desired) return { path: path.relative(fs.realpathSync(workspace), conflict), baseSha256: desired, conflict: true };
        if (preserved) conflict = path.join(dir, `${name}.conflict-${label}-${randomUUID().slice(0, 8)}${ext}`);
      } catch {
        conflict = path.join(dir, `${name}.conflict-${label}-${randomUUID().slice(0, 8)}${ext}`);
      }
    }
    fs.linkSync(temporary, conflict);
    return { path: path.relative(fs.realpathSync(workspace), conflict), baseSha256: desired, conflict: true };
  };
  try {
    const current = readText(target);
    if ((current?.sha256 ?? null) !== baseSha256) return preserve();
    if (current) {
      fs.renameSync(temporary, target);
    } else {
      try {
        fs.linkSync(temporary, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return preserve();
        throw error;
      }
    }
    return { path: relativePath, baseSha256: desired, conflict: false };
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function listWorkMateFiles(workspace: string | null) {
  if (!workspace) return [];
  const files: Array<{ path: string; size: number; revision: string; modifiedAt: number }> = [];
  let visited = 0;
  let hashBudget = 2 * 1024 * 1024;
  function walk(dir: string, depth: number) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (++visited > 3000 || files.length >= 100) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      try {
        if (depth < 4 && entry.isDirectory()) walk(full, depth + 1);
        if (!entry.isFile() || !textExtensions.has(path.extname(entry.name).toLowerCase())) continue;
        const stat = fs.statSync(full);
        let revision = String(stat.mtimeMs);
        if (stat.size <= maxFileBytes && stat.size <= hashBudget) {
          revision = digest(fs.readFileSync(full, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }));
          hashBudget -= stat.size;
        }
        files.push({ path: path.relative(workspace!, full), size: stat.size, revision, modifiedAt: stat.mtimeMs });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  try {
    walk(workspace, 0);
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
  }
  return files;
}

export function describeWorkMateFile(workspace: string, relative: string) {
  try {
    return { ...readWorkMateFile(workspace, relative), editable: true };
  } catch {
    return { path: relative, content: null, baseSha256: null, editable: false };
  }
}

interface StageData {
  root: string;
  cwd: string;
  base: Array<[string, string]>;
  writer: string;
}

function entryVersion(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return 'link:' + fs.readlinkSync(file);
  if (!stat.isFile()) return 'special';
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let bytes: number;
    while ((bytes = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
    return hash.digest('hex');
  } finally {
    fs.closeSync(descriptor);
  }
}

function inside(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function safeLink(root: string, file: string, link: string) {
  return !path.isAbsolute(link) && inside(root, path.resolve(path.dirname(file), link));
}

function scanStage(root: string, visit: (relative: string, entry: fs.Dirent) => void, copying = false, dir = '') {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (entry.name.toLowerCase() === '.git' && (!copying || !entry.isDirectory())) continue;
    if (entry.isDirectory() && IGNORED_STAGE_DIRS.has(entry.name.toLowerCase())) continue;
    const relative = path.join(dir, entry.name);
    visit(relative, entry);
    if (entry.isDirectory()) scanStage(root, visit, copying, relative);
  }
}

async function entryVersionAsync(file: string): Promise<string | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (stat.isSymbolicLink()) return 'link:' + await fs.promises.readlink(file);
  if (!stat.isFile()) return 'special';
  const fh = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let reads = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      if (++reads % 16 === 0) await yieldEventLoop();
    }
    return hash.digest('hex');
  } finally {
    await fh.close();
  }
}

async function scanStageAsync(
  root: string,
  visit: (relative: string, entry: fs.Dirent) => Promise<boolean | void> | boolean | void,
  copying = false
): Promise<boolean> {
  let visited = 0;
  async function walk(dir: string): Promise<boolean> {
    for (const entry of await fs.promises.readdir(path.join(root, dir), { withFileTypes: true })) {
      if (entry.name.toLowerCase() === '.git' && (!copying || !entry.isDirectory())) continue;
      if (entry.isDirectory() && IGNORED_STAGE_DIRS.has(entry.name.toLowerCase())) continue;
      const relative = path.join(dir, entry.name);
      if (++visited % 32 === 0) await yieldEventLoop();
      if ((await visit(relative, entry)) === false) return false;
      if (entry.isDirectory() && !(await walk(relative))) return false;
    }
    return true;
  }
  return walk('');
}

async function exceedsStageBudgetAsync(root: string, limits: StageLimits): Promise<boolean> {
  let fileCount = 0;
  let totalBytes = 0;
  let exceeded = false;
  await scanStageAsync(root, async (relative, entry) => {
    if (!entry.isFile()) return;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(path.join(root, relative));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    if (!stat.isFile()) return;
    fileCount++;
    totalBytes += stat.size;
    if (stat.size > limits.maxSingleFileBytes || fileCount > limits.maxFiles || totalBytes > limits.maxTotalBytes) {
      exceeded = true;
      return false;
    }
  }, false);
  return exceeded;
}

function safeParent(root: string, relative: string, create: boolean) {
  let parent = root;
  for (const segment of relative.split(path.sep).slice(0, -1)) {
    parent = path.join(parent, segment);
    let info = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!info) {
      if (!create) return false;
      fs.mkdirSync(parent);
      info = fs.lstatSync(parent);
    }
    if (!info.isDirectory()) throw new Error('共享目录路径已变化：' + parent);
  }
  return true;
}

function publishStageEntry(root: string, cwd: string, relative: string, expected: string | null, version: string, writer: string, identity: string) {
  safeParent(root, relative, true);
  const target = path.join(root, relative);
  const draft = path.join(cwd, relative);
  const link = version.startsWith('link:') ? version.slice(5) : null;
  if (link !== null && !safeLink(root, target, link)) throw new Error('生成的链接指向共享目录外：' + relative);
  const temporary = path.join(path.dirname(target), '.workmate-' + randomUUID());
  if (link === null) fs.copyFileSync(draft, temporary, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
  else fs.symlinkSync(link, temporary);
  try {
    const actual = entryVersion(target);
    if (actual === version) return { path: relative, baseSha256: version, conflict: false };
    if (expected === actual) {
      if (actual !== null) fs.renameSync(temporary, target);
      else {
        try { fs.linkSync(temporary, target); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          return preserve();
        }
      }
      return { path: relative, baseSha256: version, conflict: false };
    }
    return preserve();
  } finally {
    fs.rmSync(temporary, { force: true });
  }

  function preserve() {
    const { dir, name, ext } = path.parse(target);
    const label = writer.replace(/[^\p{L}\p{N}_-]/gu, '-').slice(0, 24) || 'mate';
    let conflict = path.join(dir, `${name}.conflict-${label}-${identity}${ext}`);
    const prior = entryVersion(conflict);
    if (prior === version) return { path: path.relative(root, conflict), baseSha256: version, conflict: true };
    if (prior !== null) conflict = path.join(dir, `${name}.conflict-${label}-${randomUUID().slice(0, 8)}${ext}`);
    fs.linkSync(temporary, conflict);
    return { path: path.relative(root, conflict), baseSha256: version, conflict: true };
  }
}

export function stageWorkMateWorkspace(db: DuolaWorkDatabase, attemptId: string, workspace: string, writer: string) {
  const root = fs.realpathSync(workspace);
  const drafts = path.join(os.homedir(), '.config', 'duolawork-desktop', 'workspace-drafts');
  const parent = inside(root, drafts) ? os.tmpdir() : drafts;
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (inside(root, fs.realpathSync(parent))) throw new Error('无法在共享目录之外创建工作副本');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'duolawork-mate-')));
  const base: StageData['base'] = [];
  try {
    scanStage(root, (relative, entry) => {
      const source = path.join(root, relative);
      const destination = path.join(cwd, relative);
      if (entry.isDirectory()) {
        fs.mkdirSync(destination);
        return;
      }
      if (entry.isSymbolicLink()) {
        const link = fs.readlinkSync(source);
        if (!safeLink(root, source, link)) return;
        fs.symlinkSync(link, destination);
      } else if (entry.isFile()) {
        fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
      } else return;
      if (!relative.split(path.sep).some(segment => segment.toLowerCase() === '.git')) {
        base.push([relative, entryVersion(destination)!]);
      }
    }, true);
    const stage = { root, cwd, base, writer };
    db.setSetting('workmate.stage:' + attemptId, stage);
    return openStage(db, attemptId, stage);
  } catch (error) {
    fs.rmSync(cwd, { force: true, recursive: true });
    throw error;
  }
}

export async function stageWorkMateWorkspaceAsync(
  db: DuolaWorkDatabase,
  attemptId: string,
  workspace: string,
  writer: string,
  limits: StageLimits = DEFAULT_STAGE_LIMITS
) {
  const root = await fs.promises.realpath(workspace);
  if (await exceedsStageBudgetAsync(root, limits)) return null;
  const drafts = path.join(os.homedir(), '.config', 'duolawork-desktop', 'workspace-drafts');
  const parent = inside(root, drafts) ? os.tmpdir() : drafts;
  await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
  if (inside(root, await fs.promises.realpath(parent))) throw new Error('无法在共享目录之外创建工作副本');
  const cwd = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(parent, 'duolawork-mate-')));
  const base: StageData['base'] = [];
  let hashed = 0;
  try {
    await scanStageAsync(root, async (relative, entry) => {
      const source = path.join(root, relative);
      const destination = path.join(cwd, relative);
      if (entry.isDirectory()) {
        await fs.promises.mkdir(destination);
        return;
      }
      if (entry.isSymbolicLink()) {
        const link = await fs.promises.readlink(source);
        if (!safeLink(root, source, link)) return;
        await fs.promises.symlink(link, destination);
      } else if (entry.isFile()) {
        await fs.promises.copyFile(source, destination, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
      } else return;
      if (!relative.split(path.sep).some(segment => segment.toLowerCase() === '.git')) {
        const version = await entryVersionAsync(destination);
        if (version !== null) base.push([relative, version]);
        if (++hashed % 16 === 0) await yieldEventLoop();
      }
    }, true);
    const stage = { root, cwd, base, writer };
    db.setSetting('workmate.stage:' + attemptId, stage);
    return openStage(db, attemptId, stage);
  } catch (error) {
    await fs.promises.rm(cwd, { force: true, recursive: true }).catch(() => {});
    throw error;
  }
}

export function getWorkMateStage(db: DuolaWorkDatabase, attemptId: string) {
  const stage = db.getSetting<StageData | null>('workmate.stage:' + attemptId, null);
  return stage ? openStage(db, attemptId, stage) : null;
}

function openStage(db: DuolaWorkDatabase, attemptId: string, data: StageData) {
  const { root, cwd, writer } = data;
  const base = new Map(data.base);
  const identity = digest(attemptId).slice(0, 12);
  let publicationFinished = false;
  function retainDraft() {
    if (!fs.existsSync(cwd)) return false;
    let changed = false;
    let found = 0;
    try {
      scanStage(cwd, (relative, entry) => {
        if (entry.isDirectory()) return;
        found++;
        if (!changed && entryVersion(path.join(cwd, relative)) !== base.get(relative)) changed = true;
      });
    } catch { changed = true; }
    if (!changed && found === base.size) return false;
    try { db.setSetting('workmate.stage-error:' + attemptId, true); } catch { /* Leave the files intact. */ }
    return true;
  }
  return {
    cwd, root,
    publish() {
      if (!fs.lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('暂存目录不可读');
      const current = new Map<string, string>();
      scanStage(cwd, (relative, entry) => {
        if (entry.isDirectory()) return;
        const version = entryVersion(path.join(cwd, relative));
        if (version === 'special') throw new Error('暂存目录含无法发布的特殊文件：' + relative);
        if (version !== null) current.set(relative, version);
      });
      const published: Array<{ path: string; conflict: boolean; removed?: boolean; deletionConflict?: boolean }> = [];
      for (const [relative, version] of current) {
        const baseline = base.get(relative) ?? null;
        if (version === baseline) continue;
        const result = publishStageEntry(root, cwd, relative, baseline, version, writer, identity);
        recordWorkMateFileChange(db, root, relative, result);
        published.push(result);
      }
      for (const [relative, baseline] of base) {
        if (current.has(relative) || !safeParent(root, relative, false)) continue;
        const target = path.join(root, relative);
        const actual = entryVersion(target);
        if (actual === null) continue;
        if (actual !== baseline) {
          published.push({ path: relative, conflict: false, deletionConflict: true });
          continue;
        }
        fs.unlinkSync(target);
        published.push({ path: relative, conflict: false, removed: true });
      }
      publicationFinished = true;
      return published;
    },
    retainDraft,
    markFailed() { db.setSetting('workmate.stage-error:' + attemptId, true); },
    clear() {
      if (!publicationFinished && retainDraft()) return;
      fs.rmSync(cwd, { force: true, recursive: true });
      db.sqlite.prepare('DELETE FROM v2_settings WHERE key = ?').run('workmate.stage:' + attemptId);
    },
    async publishAsync() {
      if (!(await fs.promises.lstat(cwd).catch(() => null))?.isDirectory()) throw new Error('暂存目录不可读');
      const current = new Map<string, string>();
      let hashed = 0;
      await scanStageAsync(cwd, async (relative, entry) => {
        if (entry.isDirectory()) return;
        const version = await entryVersionAsync(path.join(cwd, relative));
        if (version === 'special') throw new Error('暂存目录含无法发布的特殊文件：' + relative);
        if (version !== null) current.set(relative, version);
        if (++hashed % 16 === 0) await yieldEventLoop();
      });
      const published: Array<{ path: string; conflict: boolean; removed?: boolean; deletionConflict?: boolean }> = [];
      let processed = 0;
      for (const [relative, version] of current) {
        const baseline = base.get(relative) ?? null;
        if (version === baseline) continue;
        const result = publishStageEntry(root, cwd, relative, baseline, version, writer, identity);
        recordWorkMateFileChange(db, root, relative, result);
        published.push(result);
        if (++processed % 16 === 0) await yieldEventLoop();
      }
      for (const [relative, baseline] of base) {
        if (current.has(relative) || !safeParent(root, relative, false)) continue;
        const target = path.join(root, relative);
        const actual = await entryVersionAsync(target);
        if (actual === null) continue;
        if (actual !== baseline) {
          published.push({ path: relative, conflict: false, deletionConflict: true });
          continue;
        }
        await fs.promises.unlink(target);
        published.push({ path: relative, conflict: false, removed: true });
      }
      publicationFinished = true;
      return published;
    },
    async retainDraftAsync() {
      if (!fs.existsSync(cwd)) return false;
      let changed = false;
      let found = 0;
      try {
        await scanStageAsync(cwd, async (relative, entry) => {
          if (entry.isDirectory()) return;
          found++;
          if (!changed && (await entryVersionAsync(path.join(cwd, relative))) !== base.get(relative)) changed = true;
        });
      } catch { changed = true; }
      if (!changed && found === base.size) return false;
      try { db.setSetting('workmate.stage-error:' + attemptId, true); } catch { /* Leave the files intact. */ }
      return true;
    },
    async clearAsync() {
      if (!publicationFinished && await this.retainDraftAsync()) return;
      await fs.promises.rm(cwd, { force: true, recursive: true });
      db.sqlite.prepare('DELETE FROM v2_settings WHERE key = ?').run('workmate.stage:' + attemptId);
    }
  };
}

export function workMateFilesNote(files: Array<{ path: string; conflict: boolean; removed?: boolean; deletionConflict?: boolean }>) {
  return files.length ? '\n\n共享文件\n' + files.map(file => '- ' + file.path +
    (file.deletionConflict ? '（已有新改动，保留原件）' : file.removed ? '（已移除）' : file.conflict ? '（冲突保留稿）' : '')).join('\n') : '';
}
