import { Browser } from '@capacitor/browser';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import {
  evaluateUpdateAvailability,
  validateMobileReleaseManifest,
  type MobileReleaseManifest
} from '../../src/shared/mobile-release.js';

declare const __DW_MOBILE_VERSION_NAME__: string | undefined;
declare const __DW_MOBILE_VERSION_CODE__: number | undefined;

const BUILD_VERSION_NAME = typeof __DW_MOBILE_VERSION_NAME__ !== 'undefined' ? __DW_MOBILE_VERSION_NAME__ : '3.1.3';
const BUILD_VERSION_CODE = typeof __DW_MOBILE_VERSION_CODE__ !== 'undefined' ? __DW_MOBILE_VERSION_CODE__ : 10;

export interface InstalledAppInfo {
  platform: 'android' | 'ios' | 'web';
  applicationId: string;
  versionName: string;
  versionCode: number;
  canInstallPackages: boolean;
}

export interface AvailableUpdate extends MobileReleaseManifest {
  downloadPath?: string;
  mandatory: boolean;
  serverAddress: string;
}

export type UpdateCheckResult =
  | { status: 'available'; installed: InstalledAppInfo; update: AvailableUpdate }
  | { status: 'up-to-date'; installed: InstalledAppInfo }
  | { status: 'unavailable'; installed: InstalledAppInfo };

export type UpdateInstallOutcome =
  | 'installer_launched'
  | 'permission_required'
  | 'opened_store'
  | 'downloaded_web';

interface DownloadProgressEvent {
  receivedBytes: number;
  totalBytes: number;
  percent: number;
}

interface AppUpdaterPlugin {
  getAppVersion(): Promise<InstalledAppInfo>;
  canInstallPackages(): Promise<{ granted: boolean }>;
  openInstallPermissionSettings(): Promise<{ granted: boolean }>;
  downloadAndVerify(options: {
    url: string;
    sha256: string;
    sizeBytes: number;
    versionCode: number;
    versionName: string;
  }): Promise<{ ready: boolean; versionCode: number; sha256: string; cached: boolean }>;
  installDownloaded(options: {
    versionCode: number;
    sha256: string;
  }): Promise<{ status: 'installer_launched' | 'permission_required' }>;
  clearDownloadedUpdates(): Promise<{ ok: boolean }>;
  addListener(
    eventName: 'downloadProgress',
    listenerFunc: (event: DownloadProgressEvent) => void
  ): Promise<PluginListenerHandle>;
}

const NativeUpdater = registerPlugin<AppUpdaterPlugin>('AppUpdater');

export async function getInstalledAppVersion(): Promise<InstalledAppInfo> {
  if (Capacitor.isNativePlatform()) {
    try {
      return await NativeUpdater.getAppVersion();
    } catch {
      const platform = Capacitor.getPlatform() === 'ios' ? 'ios' : 'android';
      return {
        platform,
        applicationId: 'com.duolawork.mobile',
        versionName: BUILD_VERSION_NAME,
        versionCode: BUILD_VERSION_CODE,
        canInstallPackages: false
      };
    }
  }
  const testOverride =
    typeof window !== 'undefined'
      ? (window as Window & { __duolaworkTestAppVersion?: Partial<InstalledAppInfo> }).__duolaworkTestAppVersion
      : undefined;
  return {
    platform: testOverride?.platform ?? 'web',
    applicationId: testOverride?.applicationId ?? 'com.duolawork.mobile',
    versionName: testOverride?.versionName ?? BUILD_VERSION_NAME,
    versionCode: testOverride?.versionCode ?? BUILD_VERSION_CODE,
    canInstallPackages: Boolean(testOverride?.canInstallPackages)
  };
}

export async function canInstallPackages(): Promise<boolean> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return false;
  try {
    const res = await NativeUpdater.canInstallPackages();
    return Boolean(res.granted);
  } catch {
    return false;
  }
}

export async function checkWorkbenchUpdate(
  serverAddress: string,
  fetchJson: (path: string) => Promise<Response>,
  installed: InstalledAppInfo
): Promise<UpdateCheckResult> {
  const queryPlatform = installed.platform === 'ios' ? 'ios' : 'android';
  const response = await fetchJson(`/api/v2/mobile/release?platform=${queryPlatform}`);
  if (response.status === 404) {
    return { status: 'unavailable', installed };
  }
  const data = (await response.json().catch(() => null)) as {
    available?: boolean;
    release?: Record<string, unknown> | null;
    message?: string;
  } | null;
  if (!response.ok) {
    throw new Error(data?.message || '检查更新失败');
  }
  if (!data?.available || !data.release) {
    return { status: 'up-to-date', installed };
  }
  const manifest = validateMobileReleaseManifest(data.release);
  if (!manifest) {
    return { status: 'unavailable', installed };
  }
  const downloadPath =
    typeof data.release.downloadPath === 'string' &&
    data.release.downloadPath.startsWith('/api/v2/mobile/release/download')
      ? data.release.downloadPath
      : undefined;
  if (queryPlatform === 'android' && !downloadPath) {
    return { status: 'unavailable', installed };
  }
  const availability = evaluateUpdateAvailability(installed.versionCode, manifest);
  if (!availability.hasUpdate) {
    return { status: 'up-to-date', installed };
  }
  return {
    status: 'available',
    installed,
    update: {
      ...manifest,
      ...(downloadPath ? { downloadPath } : {}),
      mandatory: availability.mandatory,
      serverAddress: response.url ? new URL(response.url).origin : serverAddress
    }
  };
}

export async function installAvailableUpdate(
  update: AvailableUpdate,
  installed: InstalledAppInfo,
  onProgress: (percent: number) => void
): Promise<UpdateInstallOutcome> {
  const native = Capacitor.isNativePlatform();
  if (native && installed.platform === 'android') {
    if (!update.downloadPath || !update.sha256 || !update.sizeBytes) {
      throw new Error('更新包清单不完整，请在工作台重新发布安装包');
    }
    const listener = await NativeUpdater.addListener('downloadProgress', event => {
      if (typeof event?.percent === 'number') {
        onProgress(Math.max(0, Math.min(100, event.percent)));
      }
    }).catch(() => undefined);
    try {
      await NativeUpdater.downloadAndVerify({
        url: update.serverAddress + update.downloadPath,
        sha256: update.sha256,
        sizeBytes: update.sizeBytes,
        versionCode: update.versionCode,
        versionName: update.versionName
      });
    } finally {
      if (listener) await listener.remove().catch(() => {});
    }
    const installRes = await NativeUpdater.installDownloaded({
      versionCode: update.versionCode,
      sha256: update.sha256
    });
    if (installRes.status === 'permission_required') {
      const perm = await NativeUpdater.openInstallPermissionSettings();
      if (perm.granted) {
        await NativeUpdater.installDownloaded({
          versionCode: update.versionCode,
          sha256: update.sha256
        });
        return 'installer_launched';
      }
      return 'permission_required';
    }
    return 'installer_launched';
  }

  if (native && installed.platform === 'ios') {
    if (!update.storeUrl) {
      throw new Error('请联系管理员通过 TestFlight 或 App Store 更新 iOS 客户端');
    }
    await Browser.open({ url: update.storeUrl });
    return 'opened_store';
  }

  if (!update.downloadPath) {
    throw new Error('暂无可下载的安装包');
  }
  const href = update.serverAddress + update.downloadPath;
  const link = document.createElement('a');
  link.href = href;
  link.download = update.fileName || `DuolaWork-android-${update.versionName}.apk`;
  link.dataset.dwBrowserExport = 'true';
  document.body.append(link);
  link.click();
  link.remove();
  return 'downloaded_web';
}

export async function retryInstallAfterPermission(update: AvailableUpdate): Promise<'installer_launched' | 'permission_required'> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') {
    throw new Error('仅支持 Android 端直接安装');
  }
  if (!update.sha256) throw new Error('缺少安装包校验摘要');
  const first = await NativeUpdater.installDownloaded({
    versionCode: update.versionCode,
    sha256: update.sha256
  });
  if (first.status === 'installer_launched') return 'installer_launched';
  const perm = await NativeUpdater.openInstallPermissionSettings();
  if (perm.granted) {
    await NativeUpdater.installDownloaded({
      versionCode: update.versionCode,
      sha256: update.sha256
    });
    return 'installer_launched';
  }
  return 'permission_required';
}

export function formatApkSize(sizeBytes?: number): string {
  if (!sizeBytes || sizeBytes <= 0) return '';
  if (sizeBytes < 1024 * 1024) return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}
