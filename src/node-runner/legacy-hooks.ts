import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

type JsonRecord = Record<string, unknown>;
function record(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

export function retireLegacyAgyHooks(config: JsonRecord): { config: JsonRecord; removed: number } {
  const namespace = record(config['duolawork-native-cli']);
  if (!namespace) return { config, removed: 0 };
  let removed = 0;
  const prune = (entries: unknown[]): unknown[] => entries.flatMap(entry => {
    const obj = record(entry);
    if (!obj) return [entry];
    if (obj.type === 'command' && typeof obj.command === 'string' &&
        /(?:^|\/)duolawork-runtime\/[a-zA-Z0-9_-]+\/native-hook\.mjs(?=['"\s]|$)/.test(obj.command)) {
      removed++;
      return [];
    }
    if (Array.isArray(obj.hooks)) {
      const before = removed;
      const hooks = prune(obj.hooks);
      if (before !== removed) return hooks.length ? [{ ...obj, hooks }] : [];
    }
    return [entry];
  });
  const rest = { ...namespace };
  for (const event of ['SessionStart', 'PreInvocation', 'PreToolUse', 'Stop']) {
    if (!Array.isArray(rest[event])) continue;
    const before = removed;
    const remaining = prune(rest[event]);
    if (before === removed) continue;
    if (remaining.length) rest[event] = remaining;
    else delete rest[event];
  }
  if (!removed) return { config, removed };
  const updated = { ...config };
  if (Object.keys(rest).length) updated['duolawork-native-cli'] = rest;
  else delete updated['duolawork-native-cli'];
  return { config: updated, removed };
}

export function readLegacyAgyHooks(file: string, apply = false): { removed: number; backup?: string } {
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stats) return { removed: 0 };
  if (!stats.isFile()) throw new Error('AGY Hook 配置不是普通文件，请人工核对');
  const original = fs.readFileSync(file, 'utf8');
  const config = record(JSON.parse(original));
  if (!config) throw new Error('AGY Hook 配置格式无效');
  const result = retireLegacyAgyHooks(config);
  if (!apply || result.removed === 0) return { removed: result.removed };
  const unique = randomUUID();
  const backup = path.join(path.dirname(file), `hooks.json.duolawork-${unique}.bak`);
  const staged = file + '.' + unique + '.tmp';
  fs.writeFileSync(backup, original, { flag: 'wx', mode: 0o600, flush: true });
  try {
    fs.writeFileSync(staged, JSON.stringify(result.config, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    if (fs.readFileSync(file, 'utf8') !== original) throw new Error('AGY Hook 配置已变化，请重新检查');
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
  return { removed: result.removed, backup };
}
