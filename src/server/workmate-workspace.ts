import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DuolaWorkDatabase } from './db.js';

const maxFileBytes = 512 * 1024;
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

interface StageData {
  root: string;
  cwd: string;
  base: Array<[string, string]>;
  writer: string;
}

export function stageWorkMateWorkspace(db: DuolaWorkDatabase, attemptId: string, workspace: string, writer: string) {
  const root = fs.realpathSync(workspace);
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'duolawork-mate-')));
  const base = new Map<string, string>();
  try {
    for (const file of listWorkMateFiles(root)) {
      if (file.size > maxFileBytes) continue;
      const source = readWorkMateFile(root, file.path);
      if (source.content === null || source.baseSha256 === null) continue;
      const stagedPath = path.join(cwd, file.path);
      fs.mkdirSync(path.dirname(stagedPath), { recursive: true });
      fs.writeFileSync(stagedPath, source.content);
      base.set(file.path, source.baseSha256);
    }
  } catch (error) {
    fs.rmSync(cwd, { force: true, recursive: true });
    throw error;
  }
  const stage = { root, cwd, base: [...base], writer };
  try { db.setSetting('workmate.stage:' + attemptId, stage); }
  catch (error) { fs.rmSync(cwd, { force: true, recursive: true }); throw error; }
  return openStage(db, attemptId, stage);
}

export function getWorkMateStage(db: DuolaWorkDatabase, attemptId: string) {
  const stage = db.getSetting<StageData | null>('workmate.stage:' + attemptId, null);
  return stage ? openStage(db, attemptId, stage) : null;
}

function openStage(db: DuolaWorkDatabase, attemptId: string, data: StageData) {
  const { root, cwd, writer } = data;
  const base = new Map(data.base);
  return {
    cwd,
    publish() {
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('暂存目录不可读');
      return listWorkMateFiles(cwd).flatMap(file => {
        if (file.size > maxFileBytes) return [];
        const draft = readWorkMateFile(cwd, file.path);
        const baseline = base.get(file.path) ?? null;
        if (draft.content === null || draft.baseSha256 === baseline) return [];
        let parent = root;
        const segments = file.path.split(path.sep).slice(0, -1);
        for (const segment of segments) {
          parent = path.join(parent, segment);
          if (!fs.existsSync(parent)) fs.mkdirSync(parent);
          if (fs.realpathSync(parent) !== parent || !fs.statSync(parent).isDirectory()) throw new Error('工作目录已变化：' + parent);
        }
        const published = writeWorkMateFile(root, file.path, baseline, draft.content, writer, digest(attemptId).slice(0, 12));
        recordWorkMateFileChange(db, root, file.path, published);
        return [published];
      });
    },
    markFailed() { db.setSetting('workmate.stage-error:' + attemptId, true); },
    clear() {
      fs.rmSync(cwd, { force: true, recursive: true });
      db.sqlite.prepare('DELETE FROM v2_settings WHERE key = ?').run('workmate.stage:' + attemptId);
    }
  };
}

export function workMateFilesNote(files: Array<{ path: string; conflict: boolean }>) {
  return files.length ? '\n\n共享文件\n' + files.map(file => '- ' + file.path + (file.conflict ? '（冲突保留稿）' : '')).join('\n') : '';
}
