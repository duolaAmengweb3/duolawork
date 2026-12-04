import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_NODE_BUNDLE, NODE_BUNDLE_PATH, validNodeBundle, type NodeUpgrade } from '../node-runner/updater.js';

export class NodeUpgradePackages {
  private readonly key = randomBytes(32);
  private readonly tickets = new Map<string, { bytes: Buffer; expiresAt: number; nodeId: string }>();

  constructor(private readonly directory: string, private readonly commit: string, private readonly clock = Date.now) {}

  issue(nodeId: string): NodeUpgrade {
    const file = join(this.directory, 'index.mjs');
    const manifest = JSON.parse(readFileSync(join(this.directory, 'manifest.json'), 'utf8')) as NodeUpgrade;
    if (!validNodeBundle(manifest) || manifest.targetCommit !== this.commit || statSync(file).size !== manifest.sizeBytes
      || manifest.sizeBytes > MAX_NODE_BUNDLE) throw new Error('升级包与当前控制端版本不匹配');
    const bytes = readFileSync(file);
    if (bytes.length !== manifest.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== manifest.expectedSha256) {
      throw new Error('升级包校验失败');
    }
    const now = this.clock();
    for (const [id, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(id);
    if (this.tickets.size >= 16) throw new Error('升级请求过多，请稍后重试');
    const nonce = randomBytes(24).toString('hex');
    const expiresAt = now + 90_000;
    this.tickets.set(nonce, { bytes, expiresAt, nodeId });
    const sig = this.sign(nonce, expiresAt, nodeId);
    return {
      targetCommit: manifest.targetCommit, expectedSha256: manifest.expectedSha256, sizeBytes: manifest.sizeBytes,
      bundleUrl: `${NODE_BUNDLE_PATH}?nonce=${nonce}&signature=${sig.toString('hex')}`
    };
  }

  take(url: URL, nodeId: string): Buffer | null {
    const nonce = url.searchParams.get('nonce') ?? '';
    const sig = url.searchParams.get('signature') ?? '';
    const ticket = this.tickets.get(nonce);
    if (!ticket || ticket.nodeId !== nodeId || !/^[a-f0-9]{64}$/.test(sig)
      || !timingSafeEqual(this.sign(nonce, ticket.expiresAt, nodeId), Buffer.from(sig, 'hex'))) return null;
    this.tickets.delete(nonce);
    return ticket.expiresAt > this.clock() ? ticket.bytes : null;
  }

  private sign(nonce: string, expiresAt: number, nodeId: string) {
    return createHmac('sha256', this.key).update(`${nonce}:${expiresAt}:${nodeId}`).digest();
  }
}
