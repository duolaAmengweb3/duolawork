import { spawn } from 'node:child_process';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { MemberQuotaBucket, MemberQuotaGroup, MemberQuotaSnapshot } from '../../shared/types.js';
import { resolveLocalProxyEnv } from './codex-driver.js';

const authRequired = /auth[_ -]?required|unauthenticated|not (?:logged|signed) in|sign[ -]?in required|(?:please|must) (?:log|sign) in|authentication required|authorization code|keychain|no (?:stored )?credentials|sign-in or sign-out is in progress|(?:OAuth|access) token (?:is )?(?:revoked|expired)|\b401\b/i;
const profileFlag = /^--(?:app-data-dir|gemini-dir|cli_dir_name)$/;

type Json = Record<string, unknown>;
const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const nonnegative = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function readJson(raw: string): Json {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last < first) return {};
  try { return record(JSON.parse(raw.slice(first, last + 1))); }
  catch { return {}; }
}

export function quotaSnapshot(memberId: string, status: MemberQuotaSnapshot['status'], message?: string): MemberQuotaSnapshot {
  return { memberId, provider: 'antigravity', status, groups: [], fetchedAt: new Date().toISOString(), ...(message ? { message } : {}) };
}

export function parseAgyUsageQuotaOutput(
  usageRaw: string,
  creditsRaw = '',
  meta: { memberId?: string; fetchedAt?: string; usageError?: string } = {}
): MemberQuotaSnapshot {
  const base = quotaSnapshot(meta.memberId ?? '', 'unavailable');
  if (meta.fetchedAt) base.fetchedAt = meta.fetchedAt;
  const usage = readJson(usageRaw);
  const command = record(usage.command);
  if (usage.status !== 'SUCCESS' || command.name !== 'usage') {
    const raw = usageRaw + '\n' + (meta.usageError ?? '');
    if (authRequired.test(raw)) return { ...base, status: 'auth_required' };
    if (usage.status === 'UNSUPPORTED' || /(?:not supported|not available) (?:in|for|with) API[- ]key/i.test(raw)) {
      return { ...base, status: 'unsupported' };
    }
    return base;
  }
  const groups: MemberQuotaGroup[] = [];
  const data = record(command.data);
  for (const rawGroup of Array.isArray(data.groups) ? data.groups : []) {
    const group = record(rawGroup);
    const name = text(group.name);
    if (!name) continue;
    const buckets: MemberQuotaBucket[] = [];
    for (const rawBucket of Array.isArray(group.buckets) ? group.buckets : []) {
      const bucket = record(rawBucket);
      const id = text(bucket.id);
      if (!id) continue;
      const ratio = nonnegative(bucket.remaining_fraction);
      const remainingFraction = ratio !== null && ratio <= 1 ? ratio : null;
      const remainingAmount = nonnegative(bucket.remaining_amount);
      if (remainingFraction === null && remainingAmount === null) continue;
      const resetTime = text(bucket.reset_time);
      const parsedReset = Date.parse(resetTime);
      buckets.push({
        id, name: text(bucket.name) || id, window: text(bucket.window) || null, remainingFraction, remainingAmount,
        resetTime: Number.isFinite(parsedReset) && parsedReset > 0 ? new Date(parsedReset).toISOString() : null
      });
    }
    if (buckets.length) groups.push({ name, description: text(group.description) || undefined, buckets });
  }
  if (!groups.length) return { ...base, status: 'unsupported' };
  const credits = readJson(creditsRaw);
  const creditCommand = record(credits.command);
  const creditData = credits.status === 'SUCCESS' && creditCommand.name === 'credits' ? record(creditCommand.data) : {};
  const upgradeUri = text(creditData.upgrade_uri);
  return {
    ...base,
    status: 'ok',
    groups,
    remainingCredits: nonnegative(creditData.remaining_credits),
    upgradeUri: /^https:\/\/[^\s]+$/i.test(upgradeUri) ? upgradeUri : null
  };
}

export function agyProfileArgs(configured: unknown): string[] {
  const args: unknown[] = Array.isArray(configured) ? configured : [];
  const selected: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string') continue;
    const equal = arg.indexOf('=');
    if (equal >= 0) {
      if (profileFlag.test(arg.slice(0, equal)) && arg.slice(equal + 1)) selected.push(arg);
    } else if (profileFlag.test(arg)) {
      const value = args[i + 1];
      if (typeof value === 'string' && value && !value.startsWith('--')) {
        selected.push(arg, value);
        i++;
      }
    }
  }
  return selected;
}

function readAgyCommand(bin: string, profile: string[], command: '/usage' | '/credits', signal?: AbortSignal) {
  return new Promise<{ stdout: string; stderr: string }>((resolve) => {
    const separateGroup = process.platform !== 'win32';
    const child = spawn(bin, [...profile, '--print', command, '--output-format', 'json', '--print-timeout', '15s'], {
      cwd: os.tmpdir(), env: resolveLocalProxyEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: separateGroup
    });
    let stdout = '';
    let stderr = '';
    let length = 0;
    let settled = false;
    const finish = (kill = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (kill && child.pid) {
        try {
          if (separateGroup) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { child.kill('SIGKILL'); }
      }
      resolve({ stdout: kill ? '' : stdout, stderr });
    };
    const abort = () => finish(true);
    const timer = setTimeout(abort, 17_000);
    const append = (chunk: string, error: boolean) => {
      if (settled) return;
      length += Buffer.byteLength(chunk);
      if (length > 512 * 1024) return abort();
      if (error) stderr += chunk;
      else stdout += chunk;
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => append(chunk, false));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => append(chunk, true));
    child.once('error', () => finish());
    child.once('close', () => finish());
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function readAgyQuota(bin: string, memberId: string, args: unknown): Promise<MemberQuotaSnapshot> {
  const profile = agyProfileArgs(args);
  const creditsController = new AbortController();
  const credits = readAgyCommand(bin, profile, '/credits', creditsController.signal).catch(() => undefined);
  try {
    const usage = await readAgyCommand(bin, profile, '/usage');
    const meta = { memberId, usageError: usage.stderr };
    const primary = parseAgyUsageQuotaOutput(usage.stdout, '', meta);
    if (primary.status !== 'ok') return primary;
    const extra = await Promise.race([credits, delay(250, undefined, { ref: false })]);
    return extra?.stdout ? parseAgyUsageQuotaOutput(usage.stdout, extra.stdout, meta) : primary;
  } finally {
    creditsController.abort();
  }
}
