export const noticeKinds = ['confirmation', 'completion', 'failure', 'quota'] as const;
export type NoticeKind = typeof noticeKinds[number];
export const noticeSounds = ['soft', 'drop', 'breeze', 'system', 'silent'] as const;
export type NoticeSound = typeof noticeSounds[number];

export function notificationSoundFile(sound: NoticeSound | undefined, kind?: WorkbenchNotice['kind']): string | null {
  const preset: NoticeSound = sound && (noticeSounds as readonly string[]).includes(sound) ? sound : 'soft';
  if (preset === 'system' || preset === 'silent') return null;
  return kind === 'approval' ? `dw_${preset}_approval.wav` : `dw_${preset}.wav`;
}

export interface NotificationSettings {
  enabled: boolean;
  browser: boolean;
  events: Record<NoticeKind, boolean>;
  cooldownMinutes: number;
  dndStart: string;
  dndEnd: string;
  timezone: string;
  connectorId: string;
  connectorTool: string;
  connectorFormat: 'text' | 'feishu' | 'wecom' | 'webhook';
  desktopAlerts?: boolean;
  mobileAlerts?: boolean;
  alertOnApproval?: boolean;
  alertOnCompletion?: boolean;
  sound?: NoticeSound;
  soundVolume?: number;
}

export interface WorkbenchNotice {
  id: string;
  title: string;
  href: string;
  createdAt: number;
  kind?: 'approval' | 'completion' | 'failure' | 'quota';
  body?: string;
  threadId?: string;
  cardId?: string;
  sound?: NoticeSound;
  soundVolume?: number;
}

export interface MobileTarget {
  threadId: string;
  cardId?: string;
}
export interface MobileStatus {
  nodes: number;
  turns: number;
  running?: MobileTarget;
  pending: number;
  confirmation?: MobileTarget;
}
