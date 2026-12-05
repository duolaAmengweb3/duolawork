import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  validateMobileReleaseManifest,
  type MobilePlatform,
  type MobileReleaseManifest
} from '../shared/mobile-release.js';

export const MOBILE_RELEASE_DOWNLOAD_PATH = '/api/v2/mobile/release/download';

export interface MobileReleaseEntry {
  manifest: MobileReleaseManifest;
  apkPath?: string;
}

export class MobileReleaseStore {
  private readonly key = randomBytes(32);
  private readonly shaCache = new Map<string, string>();

  constructor(
    private readonly dirs: string[],
    private readonly clock: () => number = Date.now
  ) {}

  /** Resolve and integrity-verify the active mobile release for the given platform. */
  getRelease(platform: MobilePlatform): MobileReleaseEntry | null {
    for (const baseDir of this.dirs) {
      const platformDir = path.resolve(baseDir, platform);
      const manifestPath = path.join(platformDir, 'latest.json');
      if (!fs.existsSync(manifestPath)) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch {
        return null;
      }

      const manifest = validateMobileReleaseManifest(parsed);
      if (!manifest || manifest.platform !== platform) return null;

      if (platform === 'ios') {
        return { manifest };
      }

      const apkPath = path.resolve(platformDir, manifest.fileName!);
      if (path.dirname(apkPath) !== platformDir) return null;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(apkPath);
      } catch {
        return null;
      }
      if (!stat.isFile() || stat.size !== manifest.sizeBytes) return null;

      const actualSha = this.digestFileSha256(apkPath, stat);
      if (!actualSha || actualSha !== manifest.sha256) return null;
      return { manifest, apkPath };
    }
    return null;
  }

  /** Sign a short-lived HMAC URL bound to the verified APK versionCode and SHA-256. */
  issueDownloadTicket(manifest: MobileReleaseManifest, ttlMs = 10 * 60_000): string {
    if (!manifest.sha256) {
      throw new Error('Release manifest is missing sha256');
    }
    const nonce = randomBytes(16).toString('hex');
    const exp = this.clock() + ttlMs;
    const sig = this.sign(manifest.platform, manifest.versionCode, manifest.sha256, nonce, exp).toString('hex');
    return `${MOBILE_RELEASE_DOWNLOAD_PATH}?platform=${manifest.platform}&nonce=${nonce}&exp=${exp}&sig=${sig}`;
  }

  verifyDownloadTicket(url: URL, manifest: MobileReleaseManifest): boolean {
    if (!manifest.sha256) return false;
    const platform = url.searchParams.get('platform') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const expRaw = url.searchParams.get('exp') ?? '';
    const sig = url.searchParams.get('sig') ?? '';

    if (platform !== manifest.platform) return false;
    if (!/^[a-f0-9]{32}$/.test(nonce)) return false;
    if (!/^\d+$/.test(expRaw)) return false;
    if (!/^[a-f0-9]{64}$/.test(sig)) return false;

    const exp = Number(expRaw);
    if (!Number.isSafeInteger(exp) || exp <= this.clock()) return false;

    const expected = this.sign(manifest.platform, manifest.versionCode, manifest.sha256, nonce, exp);
    const provided = Buffer.from(sig, 'hex');
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  }

  private sign(platform: MobilePlatform, versionCode: number, sha256: string, nonce: string, exp: number): Buffer {
    return createHmac('sha256', this.key)
      .update(`${platform}:${versionCode}:${sha256}:${nonce}:${exp}`)
      .digest();
  }

  private digestFileSha256(filePath: string, stat: fs.Stats): string | null {
    const cacheKey = `${filePath}:${stat.mtimeMs}:${stat.size}`;
    const cached = this.shaCache.get(cacheKey);
    if (cached) return cached;

    try {
      const hash = createHash('sha256');
      const fd = fs.openSync(filePath, 'r');
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let read = 0;
        while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
          hash.update(buffer.subarray(0, read));
        }
      } finally {
        fs.closeSync(fd);
      }
      const digest = hash.digest('hex');
      if (this.shaCache.size >= 16) {
        const oldest = this.shaCache.keys().next().value;
        if (oldest) this.shaCache.delete(oldest);
      }
      this.shaCache.set(cacheKey, digest);
      return digest;
    } catch {
      return null;
    }
  }
}
