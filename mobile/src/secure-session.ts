import { Capacitor, registerPlugin } from '@capacitor/core';
import type { WorkbenchProfile } from './connection.js';

type SessionKey = { key: string };
const native = registerPlugin<{
  setToken(options: SessionKey & { token: string }): Promise<void>;
  getToken(options: SessionKey): Promise<{ token?: string }>;
  removeToken(options: SessionKey): Promise<void>;
  clearAll(): Promise<void>;
  getDeviceInfo(): Promise<{ deviceName: string }>;
  setAppearance(options: { dark: boolean }): Promise<void>;
}>('SecureSession');

const previewPrefix = 'dw-mobile-session-v1:';
const sessionKey = ({ id, address }: WorkbenchProfile) => JSON.stringify([id, address]);

export const SecureSession = {
  async setToken(profile: WorkbenchProfile, token: string) {
    const key = sessionKey(profile);
    if (Capacitor.isNativePlatform()) await native.setToken({ key, token });
    else localStorage.setItem(previewPrefix + key, token);
  },
  async getToken(profile: WorkbenchProfile) {
    const key = sessionKey(profile);
    if (Capacitor.isNativePlatform()) return (await native.getToken({ key })).token ?? null;
    return localStorage.getItem(previewPrefix + key);
  },
  async removeToken(profile: WorkbenchProfile) {
    const key = sessionKey(profile);
    if (Capacitor.isNativePlatform()) await native.removeToken({ key });
    else localStorage.removeItem(previewPrefix + key);
  },
  async clearAll() {
    if (Capacitor.isNativePlatform()) await native.clearAll();
    else for (const key of Object.keys(localStorage)) {
      if (key.startsWith(previewPrefix)) localStorage.removeItem(key);
    }
  },
  async getDeviceInfo() {
    if (Capacitor.isNativePlatform()) return native.getDeviceInfo();
    return { deviceName: 'DuolaWork 浏览器预览' };
  },
  async setAppearance(dark: boolean) {
    if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
      await native.setAppearance({ dark }).catch(() => {});
    }
  }
};
