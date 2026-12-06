export const noticeKinds = ['confirmation', 'completion', 'failure', 'quota'] as const;
export type NoticeKind = typeof noticeKinds[number];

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
