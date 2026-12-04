import { randomUUID } from 'node:crypto';
import type { PermissionMode, TurnApprovalRequest } from '../shared/types.js';
import { normalizePreviewUrl, previewIsLoopback, shareablePreviewUrl } from '../shared/preview-protocol.js';
import type { DuolaWorkDatabase } from './db.js';
import type { DynamicToolDefinition } from './drivers/types.js';

export { normalizePreviewUrl, previewIsLoopback, shareablePreviewUrl };

export type PreviewNative = (threadId: string, operation: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
const approveOnce = [
  { id: 'allow', label: '允许这一次', allow: true },
  { id: 'deny', label: '拒绝', allow: false }
];
const string = { type: 'string' };
const boolean = { type: 'boolean' };

export const PREVIEW_TOOLS: DynamicToolDefinition[] = [
  { name: 'preview_status', description: 'Read the status of the shared desktop preview.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'preview_navigate', description: 'Open an HTTPS or loopback HTTP address in the conversation preview.',
    inputSchema: { type: 'object', required: ['url'], properties: { url: string } } },
  { name: 'preview_snapshot', description: 'Read a safe snapshot of the preview and obtain target IDs for actions.',
    inputSchema: { type: 'object', properties: { screenshot: boolean } } },
  { name: 'preview_act', description: 'Click or type using a target ID from preview_snapshot, or scroll. Never enter secrets or solve verification.',
    inputSchema: { type: 'object', required: ['action'], properties: {
      action: { enum: ['click', 'type', 'scroll'], type: 'string' }, targetId: string, text: string, deltaY: { type: 'number' }
    } } }
];

export class PreviewWorkspace {
  private readonly snapshots = new Map<string, { bytes: Buffer; id: string }>();
  constructor(private readonly db: DuolaWorkDatabase, private readonly native?: PreviewNative,
    private readonly changed?: (threadId: string) => void) {}

  private urlKey(threadId: string) { return 'preview.url.' + threadId; }
  private agentKey(threadId: string) { return 'preview.agent.' + threadId; }

  get(threadId: string) {
    const snapshot = this.snapshots.get(threadId);
    return {
      url: this.db.getSetting<string>(this.urlKey(threadId), ''), agentAvailable: Boolean(this.native),
      agentEnabled: this.db.getSetting(this.agentKey(threadId), false),
      snapshotUrl: snapshot ? '/api/v2/threads/' + encodeURIComponent(threadId) + '/preview/snapshot?id=' + snapshot.id : null
    };
  }

  update(threadId: string, patch: { url?: unknown; agentEnabled?: unknown }) {
    if (patch.url !== undefined) {
      const url = shareablePreviewUrl(patch.url);
      if (!url && patch.url !== '') throw Object.assign(new Error('仅支持 HTTPS 或本机回环 HTTP 地址'), { statusCode: 400 });
      if ((url ?? '') !== this.get(threadId).url) {
        this.db.setSetting(this.urlKey(threadId), url ?? '');
        this.snapshots.delete(threadId);
      }
    }
    if (typeof patch.agentEnabled === 'boolean') this.db.setSetting(this.agentKey(threadId), patch.agentEnabled);
    this.changed?.(threadId);
    return this.get(threadId);
  }

  tools(threadId: string) {
    return this.native && this.get(threadId).agentEnabled ? PREVIEW_TOOLS : [];
  }

  snapshot(threadId: string, id: string | null) {
    const snapshot = this.snapshots.get(threadId);
    return snapshot?.id === id ? snapshot?.bytes : undefined;
  }

  async tool(threadId: string, name: string, args: Record<string, unknown>, mode: PermissionMode,
    approve?: (request: TurnApprovalRequest) => Promise<string | null>, active: () => boolean = () => true) {
    const invoke = async (operation: string, input: Record<string, unknown> = {}) => {
      if (!this.native || !this.get(threadId).agentEnabled || !active()) throw new Error('当前回合没有预览浏览器权限');
      return this.native(threadId, operation, input);
    };
    if (mode === 'read_only' && name !== 'preview_status') throw new Error('只读回合仅可查看预览状态');
    if (name === 'preview_status') return invoke('status');
    if (name === 'preview_navigate') {
      const url = normalizePreviewUrl(args.url);
      if (!url) throw new Error('仅支持 HTTPS 或本机回环 HTTP 地址');
      const result = await invoke('navigate', { url });
      this.update(threadId, { url: result.url || url });
      return result;
    }
    if (name === 'preview_snapshot') {
      const state = await invoke('status');
      const screenshot = args.screenshot === true;
      if (screenshot && mode === 'approval_required' && typeof state.url === 'string' && !previewIsLoopback(state.url)) {
        const accepted = await approve?.({ kind: 'permission', title: '共享公开网页截图',
          summary: '允许本回合读取当前预览截图', detail: new URL(state.url).origin, options: approveOnce });
        if (accepted !== 'allow') throw new Error('网页截图未获确认');
      }
      const { screenshotBase64, ...snapshot } = await invoke('snapshot', { screenshot, revision: state.revision });
      if (typeof screenshotBase64 === 'string' && screenshotBase64.length <= 6 * 1024 * 1024) {
        const id = randomUUID();
        this.snapshots.delete(threadId);
        this.snapshots.set(threadId, { id, bytes: Buffer.from(screenshotBase64, 'base64') });
        if (this.snapshots.size > 5) this.snapshots.delete(this.snapshots.keys().next().value!);
        this.changed?.(threadId);
        return { ...snapshot, screenshotUrl: this.get(threadId).snapshotUrl };
      }
      return snapshot;
    }
    if (name === 'preview_act') {
      const action = args.action;
      if (action !== 'click' && action !== 'type' && action !== 'scroll') throw new Error('不支持的预览操作');
      const input = { action, targetId: args.targetId, text: args.text, deltaY: args.deltaY };
      const checked = await invoke('inspect', input);
      if (mode === 'approval_required' && action !== 'scroll' &&
          typeof checked.url === 'string' && !previewIsLoopback(checked.url)) {
        const choice = await approve?.({ kind: 'permission', title: '确认网页操作',
          summary: action === 'click' ? '点击网页控件' : '在网页表单输入内容',
          detail: new URL(checked.url).origin + '\n' + String(checked.label ?? ''), options: approveOnce });
        if (choice !== 'allow') throw new Error('网页操作未获批准');
      }
      return invoke('act', { ...input, revision: checked.revision, targetStamp: checked.targetStamp });
    }
    throw new Error('未知的预览工具');
  }
}
