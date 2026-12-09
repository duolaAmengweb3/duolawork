import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Reuses the same sensitive file pattern as workmate-evidence.ts so secrets never enter Stage B.
export const SENSITIVE_LOCAL_FILE_RE =
  /(?:^|\/)(?:\.env(?:\.|$)|.*(?:credentials|vault|cookie|secret|private[-_]?key|auth\.json|id_rsa|id_ed25519).*)|\.(?:pem|p12|pfx|key)$/i;

export interface LocalBinaryEntry {
  absPath: string;
  rootPath: string;
  relPath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  mtimeMs: number;
  sha256?: string;
}

export function hashFileStreamSync(absPath: string): string {
  const hash = createHash('sha256');
  const fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    while ((bytes = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytes === buf.length ? buf : buf.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function isWithinAuthorizedRoot(candidatePath: string, authorizedRoots: string[]): string | null {
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidatePath);
  } catch {
    return null;
  }
  for (const rawRoot of authorizedRoots) {
    try {
      const realRoot = fs.realpathSync(rawRoot);
      const rel = path.relative(realRoot, realCandidate);
      if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) return realRoot;
    } catch { /* Ignore missing root. */ }
  }
  return null;
}

export function scanAuthorizedDirectories(
  roots: string[],
  limits: { maxEntries?: number; maxHashBytes?: number; deadlineMs?: number } = {}
): { entries: LocalBinaryEntry[]; skippedRoots: string[]; truncated: boolean } {
  const maxEntries = limits.maxEntries ?? 600;
  const maxHashBytes = limits.maxHashBytes ?? 128 * 1024 * 1024;
  const deadline = Date.now() + (limits.deadlineMs ?? 5_000);
  const entries: LocalBinaryEntry[] = [];
  const skippedRoots: string[] = [];
  let hashedBytes = 0;
  let truncated = false;

  for (const rawRoot of roots) {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(rawRoot);
      if (!fs.statSync(realRoot).isDirectory()) { skippedRoots.push(rawRoot); continue; }
    } catch { skippedRoots.push(rawRoot); continue; }

    const stack = [realRoot];
    while (stack.length > 0) {
      if (Date.now() > deadline || entries.length >= maxEntries) { truncated = true; break; }
      const dir = stack.pop()!;
      let items: fs.Dirent[];
      try { items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
      catch { continue; }
      for (const item of items) {
        if (item.name === '.git' || item.name === 'node_modules' || item.name === '.duolawork-archive' || item.isSymbolicLink()) continue;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (!item.name.startsWith('.')) stack.push(full);
          continue;
        }
        if (!item.isFile()) continue;
        const rel = path.relative(realRoot, full).replace(/\\/g, '/');
        if (SENSITIVE_LOCAL_FILE_RE.test(rel)) continue;
        try {
          const stat = fs.lstatSync(full);
          if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(full) !== full) continue;
          entries.push({
            absPath: full,
            rootPath: realRoot,
            relPath: rel,
            name: item.name,
            ext: path.extname(item.name).toLowerCase(),
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs
          });
          if (entries.length >= maxEntries || Date.now() > deadline) { truncated = true; break; }
        } catch { /* File vanished mid-scan. */ }
      }
    }
  }

  // Only hash files that share an identical byte size (fast exact pre-filter for duplicates)
  // or are non-empty clutter candidates within the byte budget.
  const bySize = new Map<number, LocalBinaryEntry[]>();
  for (const e of entries) {
    const bucket = bySize.get(e.sizeBytes) ?? [];
    bucket.push(e);
    bySize.set(e.sizeBytes, bucket);
  }
  for (const [, bucket] of bySize) {
    if (bucket.length < 2) continue;
    for (const entry of bucket) {
      if (Date.now() > deadline || hashedBytes + entry.sizeBytes > maxHashBytes) { truncated = true; break; }
      try {
        entry.sha256 = hashFileStreamSync(entry.absPath);
        hashedBytes += entry.sizeBytes;
      } catch { /* Skip unreadable file. */ }
    }
  }

  return { entries, skippedRoots, truncated };
}

export function archiveLocalFileReversible(input: {
  filePath: string;
  authorizedRoots: string[];
  expectedSha256?: string;
}): { ok: true; archivePath: string; originalPath: string; sha256: string; sizeBytes: number } | { ok: false; conflict?: boolean; error: string } {
  const realRoot = isWithinAuthorizedRoot(input.filePath, input.authorizedRoots);
  if (!realRoot) return { ok: false, error: '文件路径不在已授权目录内或为越界符号链接' };
  const realFile = fs.realpathSync(input.filePath);
  const stat = fs.lstatSync(realFile);
  if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, error: '仅允许归档普通本地文件' };
  const currentHash = hashFileStreamSync(realFile);
  if (input.expectedSha256 && currentHash !== input.expectedSha256) {
    return { ok: false, conflict: true, error: '文件在扫描后已被外部修改，已中止归档以防误删最新内容' };
  }
  const archiveDir = path.join(realRoot, '.duolawork-archive');
  fs.mkdirSync(archiveDir, { recursive: true });
  const rel = path.relative(realRoot, realFile);
  const safeBase = rel.replace(/[\\/]+/g, '__');
  let archivePath = path.join(archiveDir, `${Date.now()}_${safeBase}`);
  let n = 1;
  while (fs.existsSync(archivePath)) {
    archivePath = path.join(archiveDir, `${Date.now()}_${n++}_${safeBase}`);
  }
  fs.renameSync(realFile, archivePath);
  return { ok: true, archivePath, originalPath: realFile, sha256: currentHash, sizeBytes: stat.size };
}

export function restoreArchivedLocalFile(input: {
  archivePath: string;
  originalPath: string;
  authorizedRoots: string[];
}): { ok: true; restoredPath: string; renamedFromConflict: boolean } | { ok: false; error: string } {
  const realRoot = isWithinAuthorizedRoot(input.archivePath, input.authorizedRoots);
  if (!realRoot || !fs.existsSync(input.archivePath)) return { ok: false, error: '归档副本不存在或不在授权根目录内' };
  const resolvedOrig = path.resolve(input.originalPath);
  const relOrig = path.relative(realRoot, resolvedOrig);
  if (!relOrig || relOrig.startsWith('..') || path.isAbsolute(relOrig)) {
    return { ok: false, error: '原路径不在授权根目录内，拒绝恢复' };
  }
  fs.mkdirSync(path.dirname(resolvedOrig), { recursive: true });
  let dest = resolvedOrig;
  let renamed = false;
  if (fs.existsSync(dest)) {
    const ext = path.extname(resolvedOrig);
    const stem = resolvedOrig.slice(0, resolvedOrig.length - ext.length);
    dest = `${stem}.restored-${Date.now()}${ext}`;
    renamed = true;
  }
  fs.renameSync(input.archivePath, dest);
  return { ok: true, restoredPath: dest, renamedFromConflict: renamed };
}
