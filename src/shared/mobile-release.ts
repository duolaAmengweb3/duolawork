export const MOBILE_APPLICATION_ID = 'com.duolawork.mobile';
export const MAX_MOBILE_APK_BYTES = 150 * 1024 * 1024;

export type MobilePlatform = 'android' | 'ios';

export interface MobileReleaseManifest {
  platform: MobilePlatform;
  applicationId: string;
  versionCode: number;
  versionName: string;
  minVersionCode: number;
  fileName?: string;
  sizeBytes?: number;
  sha256?: string;
  signerSha256?: string;
  storeUrl?: string;
  publishedAt: string;
  notes: string;
}

export type MobileReleasePayload = MobileReleaseManifest & {
  downloadPath?: string;
};

export interface MobileReleaseResponse {
  available: boolean;
  release: MobileReleasePayload | null;
}

export function isSafeApkFileName(name: string): boolean {
  return (
    typeof name === 'string' &&
    name.length > 4 &&
    name.length <= 128 &&
    !name.includes('..') &&
    /^[A-Za-z0-9._-]+\.apk$/.test(name)
  );
}

export function isValidSha256Hex(hex: string): boolean {
  return typeof hex === 'string' && /^[a-f0-9]{64}$/.test(hex);
}

export function isValidVersionName(name: string): boolean {
  return typeof name === 'string' && name.length <= 40 && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(name);
}

function isValidHttpsStoreUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Validate and normalize a mobile release manifest so untrusted fields never reach clients. */
export function validateMobileReleaseManifest(raw: unknown): MobileReleaseManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const platform = obj.platform;
  if (platform !== 'android' && platform !== 'ios') return null;
  if (obj.applicationId !== MOBILE_APPLICATION_ID) return null;

  const versionCode = obj.versionCode;
  if (typeof versionCode !== 'number' || !Number.isSafeInteger(versionCode) || versionCode < 1) return null;

  const versionName = typeof obj.versionName === 'string' ? obj.versionName.trim() : '';
  if (!isValidVersionName(versionName)) return null;

  const minRaw = obj.minVersionCode === undefined ? 0 : obj.minVersionCode;
  if (typeof minRaw !== 'number' || !Number.isSafeInteger(minRaw) || minRaw < 0) return null;

  const publishedAt =
    typeof obj.publishedAt === 'string' && !Number.isNaN(Date.parse(obj.publishedAt))
      ? new Date(obj.publishedAt).toISOString()
      : '';
  const notes = typeof obj.notes === 'string' ? obj.notes.trim().slice(0, 2000) : '';

  if (platform === 'android') {
    const fileName = typeof obj.fileName === 'string' ? obj.fileName.trim() : '';
    const sizeBytes = obj.sizeBytes;
    const sha256 = typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
    if (!isSafeApkFileName(fileName)) return null;
    if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_MOBILE_APK_BYTES) {
      return null;
    }
    if (!isValidSha256Hex(sha256)) return null;
    let signerSha256: string | undefined;
    if (obj.signerSha256 !== undefined) {
      if (typeof obj.signerSha256 !== 'string') return null;
      const cleanSigner = obj.signerSha256.trim().toLowerCase();
      if (!isValidSha256Hex(cleanSigner)) return null;
      signerSha256 = cleanSigner;
    }
    return {
      platform,
      applicationId: MOBILE_APPLICATION_ID,
      versionCode,
      versionName,
      minVersionCode: minRaw,
      fileName,
      sizeBytes,
      sha256,
      ...(signerSha256 ? { signerSha256 } : {}),
      publishedAt,
      notes
    };
  }

  let storeUrl: string | undefined;
  if (obj.storeUrl !== undefined) {
    if (!isValidHttpsStoreUrl(obj.storeUrl)) return null;
    storeUrl = obj.storeUrl.trim();
  }
  return {
    platform,
    applicationId: MOBILE_APPLICATION_ID,
    versionCode,
    versionName,
    minVersionCode: minRaw,
    ...(storeUrl ? { storeUrl } : {}),
    publishedAt,
    notes
  };
}

export function evaluateUpdateAvailability(
  currentVersionCode: number,
  release: MobileReleaseManifest | null
): { hasUpdate: boolean; mandatory: boolean } {
  if (!release || !Number.isInteger(currentVersionCode) || currentVersionCode < 0) {
    return { hasUpdate: false, mandatory: false };
  }
  const hasUpdate = release.versionCode > currentVersionCode;
  const mandatory = hasUpdate && release.minVersionCode > currentVersionCode;
  return { hasUpdate, mandatory };
}
