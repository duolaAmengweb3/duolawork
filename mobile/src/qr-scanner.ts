import { Capacitor, registerPlugin } from '@capacitor/core';

export interface QrScanResult {
  content?: string;
  cancelled?: boolean;
}

const native = registerPlugin<{
  scan(): Promise<QrScanResult>;
  scanFromPhoto(): Promise<QrScanResult>;
}>('QrScanner');

export const QrScanner = {
  isNativeAvailable(): boolean {
    return Capacitor.isNativePlatform();
  },
  async scan(): Promise<QrScanResult> {
    if (!Capacitor.isNativePlatform()) {
      throw new Error('当前浏览器预览不支持相机扫码，请使用「粘贴配对链接」或「手动输入网址」');
    }
    return native.scan();
  },
  async scanFromPhoto(): Promise<QrScanResult> {
    if (!Capacitor.isNativePlatform()) {
      throw new Error('当前浏览器预览不支持从相册读取二维码，请使用「粘贴配对链接」');
    }
    return native.scanFromPhoto();
  }
};
