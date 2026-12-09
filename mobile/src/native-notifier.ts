import { Capacitor, registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export type NativeNoticeTap = {
  threadId: string;
  cardId?: string;
};

type NativeNotifierPlugin = {
  getPermissionStatus(): Promise<{ granted: boolean }>;
  requestPermission(): Promise<{ granted: boolean }>;
  notify(options: {
    id: string;
    kind?: 'approval' | 'completion' | 'failure' | 'quota';
    sound?: 'soft' | 'drop' | 'breeze' | 'system' | 'silent';
    title: string;
    body?: string;
    threadId?: string;
    cardId?: string;
  }): Promise<{ shown: boolean; reason?: string }>;
  takePendingTap(): Promise<{ tap?: NativeNoticeTap }>;
  addListener(eventName: 'notificationTapped', listenerFunc: (tap: NativeNoticeTap) => void): Promise<PluginListenerHandle>;
};

const plugin = registerPlugin<NativeNotifierPlugin>('NativeNotifier');
const isAndroidNative = () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';

export const NativeNotifier = {
  isNativeAvailable: () => isAndroidNative(),
  async getPermissionStatus(): Promise<boolean> {
    if (!isAndroidNative()) return false;
    try {
      const res = await plugin.getPermissionStatus();
      return Boolean(res?.granted);
    } catch {
      return false;
    }
  },
  async requestPermission(): Promise<boolean> {
    if (!isAndroidNative()) return false;
    try {
      const res = await plugin.requestPermission();
      return Boolean(res?.granted);
    } catch {
      return false;
    }
  },
  async notify(notice: {
    id: string;
    kind?: 'approval' | 'completion' | 'failure' | 'quota';
    sound?: 'soft' | 'drop' | 'breeze' | 'system' | 'silent';
    title: string;
    body?: string;
    threadId?: string;
    cardId?: string;
  }): Promise<boolean> {
    if (!isAndroidNative()) return false;
    try {
      const res = await plugin.notify(notice);
      return Boolean(res?.shown);
    } catch {
      return false;
    }
  },
  async takePendingTap(): Promise<NativeNoticeTap | null> {
    if (!isAndroidNative()) return null;
    try {
      const res = await plugin.takePendingTap();
      return res?.tap ?? null;
    } catch {
      return null;
    }
  },
  addTapListener(listener: (tap: NativeNoticeTap) => void): Promise<PluginListenerHandle> | null {
    if (!isAndroidNative()) return null;
    return plugin.addListener('notificationTapped', listener);
  }
};
