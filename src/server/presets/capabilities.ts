import type { PresetCapabilityEntry, PresetCapabilityStatus, PresetGapNotice, PresetMateConfig } from '../../shared/types.js';
import type { PresetConnectorMeta } from './types.js';

export function classifyConnectorError(err: unknown): PresetGapNotice['kind'] {
  const msg = String((err as Error)?.message ?? err ?? '');
  if (/401|unauthorized|unauthenticated|auth_required|invalid_grant|令牌|授权失效|access.?token|refresh.?token|\btoken (?:expired|revoked)/i.test(msg)) return 'auth_required';
  if (/429|rate.?limit|too many|quota/i.test(msg)) return 'rate_limited';
  return 'offline';
}

export function normalizeConnectorRows(raw: any): Array<{ id: string; name: string; service: string; status: string }> {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.connectors) ? raw.connectors
    : Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.result) ? raw.result : [];
  return list
    .filter((item: any) => item && typeof item === 'object' && (item.id || item.connectorId))
    .map((item: any) => ({
      id: String(item.id || item.connectorId),
      name: String(item.name || item.title || item.id || item.connectorId),
      service: String(item.service || item.provider || item.kind || '').toLowerCase(),
      status: String(item.status || 'active').toLowerCase()
    }));
}

export function normalizeDiscoveredTools(raw: any): Set<string> {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items
    : Array.isArray(raw?.tools) ? raw.tools : Array.isArray(raw?.result?.tools) ? raw.result.tools : [];
  const names = new Set<string>();
  for (const item of list) {
    const name = typeof item === 'string' ? item : item?.toolName || item?.name;
    if (typeof name === 'string' && name.trim()) names.add(name.trim());
  }
  return names;
}

export function buildConnectorCapabilityMatrix(input: {
  presetId: string;
  config: PresetMateConfig;
  connectors: PresetConnectorMeta[];
  projectRoot?: string | null;
}): { capabilities: PresetCapabilityEntry[]; gaps: PresetGapNotice[] } {
  const capabilities: PresetCapabilityEntry[] = [];
  const gaps: PresetGapNotice[] = [];
  const selectedIds = new Set(input.config.connectorIds);
  const activeConnectors = selectedIds.size > 0
    ? input.connectors.filter(c => selectedIds.has(c.id))
    : input.connectors.filter(c => c.status === 'active');

  if (input.presetId === 'kb-file-hygiene') {
    if (input.config.localDirectories.length > 0) {
      capabilities.push({
        connectorId: 'local_files',
        connectorName: '授权本地目录',
        service: 'local-fs',
        capability: 'binary_hash_archive',
        label: '二进制哈希比对与可逆归档',
        status: 'available'
      });
    } else {
      capabilities.push({
        connectorId: 'local_files',
        connectorName: '授权本地目录',
        service: 'local-fs',
        capability: 'binary_hash_archive',
        label: '本地目录整理（未授权目录）',
        status: 'unsupported',
        reason: '可在配置中勾选授权目录后扫描大文件与重复二进制'
      });
    }
    capabilities.push({
      connectorId: 'duolawork_space',
      connectorName: 'DuolaWork 协作空间',
      service: 'space',
      capability: 'space_hygiene',
      label: '文档与文件查重整理',
      status: 'available'
    });
  }

  for (const conn of activeConnectors) {
    if (conn.error) {
      const kind = classifyConnectorError(conn.error);
      const status: PresetCapabilityStatus = kind === 'auth_required' ? 'auth_required' : 'offline';
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'connection', label: '数据源连接', status, reason: conn.error
      });
      gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind, summary: `${conn.name} 当前不可达：${conn.error}` });
      continue;
    }
    if (conn.status !== 'active') {
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'connection', label: '连接状态', status: 'unsupported', reason: '连接器在 DuolaBase 中处于禁用状态'
      });
      gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported', summary: `${conn.name} 当前已停用` });
      continue;
    }

    if (conn.service === 'google-gmail' && input.presetId === 'inbox-signal') {
      const canRead = conn.tools.has('gmail_list_messages') && conn.tools.has('gmail_get_message');
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'read_messages', label: '邮件摘要与账单追踪',
        status: canRead ? 'readonly' : 'unsupported',
        reason: canRead ? '当前仅开放只读工具，仅出摘要与提醒，不提供归档按钮' : '缺少 Gmail 读取工具'
      });
      gaps.push({
        sourceId: conn.id, sourceLabel: conn.name, kind: canRead ? 'read_only' : 'unsupported',
        summary: canRead ? `${conn.name} 当前为只读能力，支持摘要/订阅提醒，暂不支持自动归档/标记` : `${conn.name} 缺少读取能力`
      });
    } else if (conn.service === 'netease-163-mail' && input.presetId === 'inbox-signal') {
      const canList = conn.tools.has('list_messages') && conn.tools.has('read_message');
      const canMark = conn.tools.has('mark_message');
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'paginate_messages', label: '分页枚举与只读摘要',
        status: canList ? 'available' : 'unsupported',
        reason: canList ? '采用 list_messages 分页，避免 search_messages 200 信封上限漏账单' : '缺少 163 列表工具'
      });
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'mark_seen_flagged', label: '标记已读 / 星标（mark_message）',
        status: canMark ? 'available' : 'unsupported'
      });
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'archive_move', label: '文件夹移动 / 归档 / 标签',
        status: 'unsupported', reason: '当前 163 直连未提供移动或标签工具，需在原邮箱操作'
      });
      gaps.push({
        sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported',
        summary: `${conn.name} 当前仅支持标记已读/星标，不支持移动归档文件夹`
      });
    } else if (conn.service === 'notion' && input.presetId === 'kb-file-hygiene') {
      const canSearch = conn.tools.has('notion-search') && conn.tools.has('notion-fetch');
      const canRestore = conn.tools.has('notion-restore-pages') && conn.tools.has('notion-delete-pages');
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'search_index', label: 'Notion 页面检索与比对',
        status: canSearch ? 'limited' : 'unsupported',
        reason: canSearch ? '基于检索索引枚举，共享权限未知且 Free/Plus 不支持按时间全量过滤' : '缺少 notion-search/fetch'
      });
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'archive_restore', label: '归档/删除与恢复（非远端原子锁）',
        status: canRestore ? 'limited' : 'unsupported',
        reason: '执行前先 fetch 复核内容哈希，无远端原子条件锁'
      });
      gaps.push({
        sourceId: conn.id, sourceLabel: conn.name, kind: 'incomplete_cursor',
        summary: `${conn.name} 为检索索引范围扫描；页面共享权限状态若未返回则标注未知，不自动删较早页`
      });
    } else if ((conn.service === 'feishu' || conn.service === 'duolawork-feishu') &&
      (input.presetId === 'inbox-signal' || input.presetId === 'kb-file-hygiene')) {
      const label = input.presetId === 'inbox-signal' ? '飞书群聊消息拉取与待办脱水' : '飞书云文档枚举';
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'feishu_listing', label, status: 'unsupported',
        reason: '当前飞书连接器仅暴露租户检查/单篇读取/发消息，尚未提供列表枚举接口'
      });
      gaps.push({
        sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported',
        summary: `${conn.name} 尚无消息/文档枚举工具，相关子模块暂标记能力待补齐`
      });
    } else if (conn.service === 'github-mcp' && input.presetId === 'code-guard') {
      const canRead = conn.tools.has('get_file_contents') || conn.tools.has('issue_read');
      capabilities.push({
        connectorId: conn.id, connectorName: conn.name, service: conn.service,
        capability: 'github_read', label: 'GitHub 仓库静态线索核对',
        status: canRead ? 'readonly' : 'unsupported'
      });
    }
  }

  if (input.presetId === 'code-guard') {
    if (input.projectRoot) {
      capabilities.push({
        connectorId: 'project_workspace',
        connectorName: '项目工作区',
        service: 'workspace-fs',
        capability: 'static_secret_scan',
        label: '静态密钥/高危模式与仓库卫生扫描（只读脱敏）',
        status: 'available'
      });
    } else {
      gaps.push({
        sourceId: 'project_workspace', sourceLabel: '项目工作区', kind: 'unsupported',
        summary: '当前项目未绑定工作目录，仅可显示配置检查'
      });
    }
  }

  return { capabilities, gaps };
}
