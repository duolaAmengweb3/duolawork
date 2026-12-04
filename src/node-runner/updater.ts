import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_NODE_BUNDLE = 32 * 1024 * 1024;
export const NODE_BUNDLE_PATH = '/api/v2/nodes/upgrade-bundle';

export interface NodeUpgrade {
  targetCommit: string;
  bundleUrl: string;
  expectedSha256: string;
  sizeBytes: number;
}

export function validNodeBundle(value: Partial<NodeUpgrade>): value is NodeUpgrade {
  return typeof value.targetCommit === 'string' && /^[a-f0-9]{7,40}$/.test(value.targetCommit)
    && typeof value.expectedSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.expectedSha256)
    && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes! > 0 && value.sizeBytes! <= MAX_NODE_BUNDLE;
}

export async function downloadNodeBundle(
  request: NodeUpgrade, serverUrl: string, root: string, nodeToken: string, fetcher = fetch
): Promise<void> {
  if (!validNodeBundle(request) || typeof request.bundleUrl !== 'string') throw new Error('Invalid node package manifest');
  const server = new URL(serverUrl);
  const url = new URL(request.bundleUrl, server);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.origin !== server.origin || url.pathname !== NODE_BUNDLE_PATH || url.username || url.password
    || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
    throw new Error('Unsafe node package URL');
  }
  const folder = join(root, 'releases', request.expectedSha256);
  const file = join(folder, 'index.mjs');
  const temporary = file + '.tmp';
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const result = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(45_000), headers: { Authorization: 'Bearer ' + nodeToken } });
  if (!result.ok || !result.body) throw new Error('Node package unavailable');
  const digest = createHash('sha256');
  let received = 0;
  try {
    await pipeline(Readable.fromWeb(result.body as import('node:stream/web').ReadableStream), new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > request.sizeBytes) return done(new Error('Node package size mismatch'));
        digest.update(chunk);
        done(null, chunk);
      }
    }), createWriteStream(temporary, { flags: 'w', mode: 0o600, flush: true }));
    if (received !== request.sizeBytes) throw new Error('Node package size mismatch');
    if (digest.digest('hex') !== request.expectedSha256) throw new Error('Node package SHA-256 mismatch');
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }); }
}

export const NODE_BOOT_WINDOW_MS = 30_000;

export async function drainNode(active: () => number, wait = () => new Promise(resolve => setTimeout(resolve, 200))) {
  while (active() > 0) await wait();
}
