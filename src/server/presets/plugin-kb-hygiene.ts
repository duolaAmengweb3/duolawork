import fs from 'node:fs';
import path from 'node:path';
import type { PresetGapNotice } from '../../shared/types.js';
import { buildConnectorCapabilityMatrix, classifyConnectorError } from './capabilities.js';
import {
  archiveLocalFileReversible,
  hashFileStreamSync,
  isWithinAuthorizedRoot,
  restoreArchivedLocalFile,
  scanAuthorizedDirectories,
  type LocalBinaryEntry
} from './local-binary-adapter.js';
import type {
  PresetActionContext,
  PresetConnectorMeta,
  PresetExecOutcome,
  PresetMatePlugin,
  PresetReadBackOutcome,
  PresetScanCandidate,
  PresetScanContext,
  PresetScanOutput
} from './types.js';

const KB_SCREENSHOT_RE = /(?:screenshot|screen.?shot|截屏|屏幕快照|微信图片|wx_camera)/i;

function selectConnectors(ctx: PresetScanContext): PresetConnectorMeta[] {
  const ids = new Set(ctx.instance.config.connectorIds);
  return ids.size > 0
    ? ctx.connectors.filter(c => ids.has(c.id))
    : ctx.connectors.filter(c => c.status === 'active');
}

function normalizeTitle(t: string): string {
  return t.trim().toLowerCase().replace(/\s+/g, ' ');
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function extractNotionResults(raw: any): Array<Record<string, any>> {
  if (!raw) return [];
  if (Array.isArray(raw.results)) return raw.results;
  if (Array.isArray(raw.items)) return raw.items;
  if (Array.isArray(raw.pages)) return raw.pages;
  if (Array.isArray(raw.content)) {
    for (const part of raw.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try {
          const parsed = JSON.parse(part.text);
          if (Array.isArray(parsed?.results)) return parsed.results;
          if (Array.isArray(parsed)) return parsed;
        } catch { /* Non-JSON text chunk. */ }
      }
    }
  }
  return [];
}

function extractNotionTitle(page: Record<string, any>): string {
  if (typeof page.title === 'string' && page.title.trim()) return page.title.trim();
  const props = page.properties;
  if (props && typeof props === 'object') {
    for (const val of Object.values(props) as Array<Record<string, any>>) {
      if (val?.type === 'title' && Array.isArray(val.title)) {
        const text = val.title.map((t: any) => t?.plain_text || t?.text?.content || '').join('').trim();
        if (text) return text;
      }
    }
  }
  return '(无标题页面)';
}

function isTimeoutError(err: unknown): boolean {
  return /timeout|timed.?out|abort|ECONN|ETIMEDOUT|network|超时/i.test(String((err as Error)?.message ?? err ?? ''));
}

export const kbFileHygienePlugin: PresetMatePlugin = {
  manifest: {
    id: 'kb-file-hygiene',
    version: '1.0.0',
    title: '知识库与文件整理',
    titleEn: 'KB & File Hygiene',
    description: '基于二进制 SHA-256 比对本地重复文件、梳理协作空间重复文档与 Notion 索引线索；清理均需二次确认且可逆恢复。',
    scope: 'personal_global',
    defaultModuleTitles: {
      metrics: '覆盖范围与健康概览',
      actionList: '确认后可逆归档',
      digestList: '冗余与索引线索摘要'
    },
    supportedServices: ['notion', 'feishu', 'duolawork-feishu'],
    supportsLocalDirectories: true
  },

  probeCapabilities({ config, connectors, projectRoot }) {
    return buildConnectorCapabilityMatrix({ presetId: 'kb-file-hygiene', config, connectors, projectRoot });
  },

  async scanStageA(ctx: PresetScanContext): Promise<PresetScanOutput> {
    const candidates: PresetScanCandidate[] = [];
    const gaps: PresetGapNotice[] = [];
    const scannedSources: string[] = [];
    const maxTotal = Math.max(1, ctx.budget.maxItems);

    const pushWithOverflow = (list: PresetScanCandidate[], overflow: PresetScanCandidate[]) => {
      for (const item of list) {
        if (candidates.length < maxTotal) candidates.push(item);
        else overflow.push(item);
      }
    };

    // 1. Local Authorized Directories (binary SHA-256 exact match + clutter clues)
    const dirs = ctx.instance.config.localDirectories;
    if (dirs.length > 0 && ctx.canStillRun()) {
      const localCursor = ctx.getCursor('local_files');
      const localOverflow: PresetScanCandidate[] = [];
      if (localCursor.pendingCandidates.length > 0) {
        pushWithOverflow(localCursor.pendingCandidates, localOverflow);
        ctx.saveCursor({
          sourceKey: 'local_files',
          cursorValue: localOverflow.length > 0 ? 'pending_overflow' : 'done',
          pendingCandidates: localOverflow,
          coverage: { ...localCursor.coverage, resumedAt: new Date().toISOString(), remaining: localOverflow.length }
        });
        scannedSources.push(`本地目录续扫(${localCursor.pendingCandidates.length - localOverflow.length}条)`);
      } else {
        const res = scanAuthorizedDirectories(dirs, {
          maxEntries: Math.max(50, Math.min(ctx.budget.maxItems * 6, 800)),
          maxHashBytes: Math.min(ctx.budget.maxBytes, 128 * 1024 * 1024),
          deadlineMs: Math.min(ctx.budget.deadlineMs, 6_000)
        });
        for (const bad of res.skippedRoots) {
          gaps.push({ sourceId: bad, sourceLabel: path.basename(bad) || bad, kind: 'offline', summary: `本地目录不可访问或不存在：${bad}` });
        }
        const byHash = new Map<string, LocalBinaryEntry[]>();
        const localCandidates: PresetScanCandidate[] = [];
        for (const e of res.entries) {
          if (!e.sha256) continue;
          const group = byHash.get(e.sha256) ?? [];
          group.push(e);
          byHash.set(e.sha256, group);
        }
        for (const [sha, group] of byHash) {
          if (group.length < 2) continue;
          const totalDupBytes = group[0].sizeBytes * (group.length - 1);
          // Equal treatment of all copies: never bias auto-deleting older copy!
          const copies = group.map(g => ({
            path: g.absPath, relPath: g.relPath, rootPath: g.rootPath,
            parentDir: path.basename(path.dirname(g.absPath)), sizeBytes: g.sizeBytes, mtimeMs: g.mtimeMs, sha256: sha
          }));
          localCandidates.push({
            connectorId: 'local_files',
            externalObjectId: `sha256:${sha.slice(0, 16)}`,
            ruleKey: 'local_exact_dup',
            evidenceVersion: `${sha.slice(0, 16)}:${group.length}`,
            moduleKind: 'action_list',
            severity: totalDupBytes >= 5 * 1024 * 1024 ? 'high' : 'medium',
            evidenceLevel: 'confirmed',
            title: `本地完全重复文件（${group.length} 份 · 可省 ${formatBytes(totalDupBytes)}）`,
            summary: `SHA-256 ${sha.slice(0, 10)} 字节完全一致；请按目录与用途自选保留哪份，其余可逆归档至 .duolawork-archive。`,
            sourceLabel: '授权本地目录',
            details: { sha256: sha, sizeBytes: group[0].sizeBytes, copies },
            actions: copies.map(cp => ({
              actionType: 'local_archive',
              label: `归档副本：${path.basename(cp.path)} (${cp.parentDir})`,
              reversible: true,
              atomicConditional: true,
              capabilityStatus: 'available',
              targetSummary: cp.path,
              payload: { filePath: cp.path, expectedSha256: sha }
            }))
          });
        }
        for (const e of res.entries) {
          if (byHash.get(e.sha256 ?? '') && (byHash.get(e.sha256!)?.length ?? 0) >= 2) continue;
          const isLarge = e.sizeBytes >= 50 * 1024 * 1024;
          const isShotClutter = KB_SCREENSHOT_RE.test(e.name) && e.sizeBytes >= 256 * 1024;
          if (!isLarge && !isShotClutter) continue;
          localCandidates.push({
            connectorId: 'local_files',
            externalObjectId: e.absPath,
            ruleKey: 'local_clutter',
            evidenceVersion: `${e.sizeBytes}:${Math.trunc(e.mtimeMs)}`,
            moduleKind: 'digest_list',
            severity: isLarge ? 'medium' : 'low',
            evidenceLevel: 'inferred',
            title: `${isLarge ? '大体积文件' : '临时截图候选'}：${e.name}`,
            summary: `${formatBytes(e.sizeBytes)} · 位于 ${e.relPath}（仅线索摘要，未自动清理）`,
            sourceLabel: '授权本地目录',
            details: { path: e.absPath, relPath: e.relPath, sizeBytes: e.sizeBytes, mtimeMs: e.mtimeMs }
          });
        }
        pushWithOverflow(localCandidates, localOverflow);
        ctx.saveCursor({
          sourceKey: 'local_files',
          cursorValue: res.truncated || localOverflow.length > 0 ? 'partial' : 'done',
          pendingCandidates: localOverflow,
          coverage: { roots: dirs.length, entries: res.entries.length, truncated: res.truncated, remaining: localOverflow.length }
        });
        if (res.truncated || localOverflow.length > 0) {
          gaps.push({
            sourceId: 'local_files', sourceLabel: '授权本地目录', kind: 'incomplete_cursor',
            summary: `本地扫描受预算限制，尚余 ${localOverflow.length} 条待续扫或部分目录未遍览（已保存断点）`
          });
        }
        scannedSources.push(`本地目录(${dirs.length}个/${res.entries.length}文件)`);
      }
    }

    // 2. DuolaWork Space duplicate titles / hygiene clues (lightweight SQLite check)
    if (ctx.canStillRun()) {
      const threads = ctx.db.sqlite.prepare("SELECT id, title FROM v2_threads WHERE status='active' ORDER BY updated_at DESC LIMIT 30")
        .all() as Array<{ id: string; title: string }>;
      const seenItems = new Map<string, Array<{ id: string; kind: string; title: string; threadTitle: string }>>();
      const visitedKeys = new Set<string>();
      for (const th of threads) {
        try {
          for (const item of ctx.space.listSpace(th.id).items) {
            const key = `${item.kind}:${item.id}`;
            if (visitedKeys.has(key)) continue;
            visitedKeys.add(key);
            const norm = normalizeTitle(item.title);
            if (!norm) continue;
            const list = seenItems.get(norm) ?? [];
            list.push({ id: item.id, kind: item.kind, title: item.title, threadTitle: th.title });
            seenItems.set(norm, list);
          }
        } catch { /* Ignore isolated space lookup error. */ }
      }
      for (const [, group] of seenItems) {
        if (group.length < 2 || candidates.length >= maxTotal) continue;
        candidates.push({
          connectorId: 'duolawork_space',
          externalObjectId: `space_dup:${normalizeTitle(group[0].title)}`,
          ruleKey: 'space_dup_title',
          evidenceVersion: `${group.length}`,
          moduleKind: 'digest_list',
          severity: 'low',
          evidenceLevel: 'inferred',
          title: `协作空间重名条目（${group.length} 处）：${group[0].title}`,
          summary: `分布于会话「${group.map(g => g.threadTitle).slice(0, 3).join(' / ')}」中，可归并引用。`,
          sourceLabel: 'DuolaWork 空间',
          details: { items: group }
        });
      }
      scannedSources.push(`协作空间(${visitedKeys.size}项)`);
    }

    // 3. Selected External Connectors (Notion + Feishu)
    const selected = selectConnectors(ctx);
    for (const conn of selected) {
      if (!ctx.canStillRun() || ctx.overBudget()) {
        gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'incomplete_cursor', summary: `${conn.name} 本轮受预算上限暂缓，待下轮续扫` });
        continue;
      }
      if (conn.error) {
        gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: classifyConnectorError(conn.error), summary: `${conn.name} 连接异常：${conn.error}` });
        continue;
      }
      if (conn.status !== 'active') {
        gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported', summary: `${conn.name} 当前已停用` });
        continue;
      }
      if (conn.service === 'feishu' || conn.service === 'duolawork-feishu') {
        gaps.push({
          sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported',
          summary: `${conn.name} 当前仅暴露单篇文档读取与发消息工具，缺少云文档目录枚举能力（已标注待补齐）`
        });
        continue;
      }
      if (conn.service === 'notion') {
        if (!conn.tools.has('notion-search')) {
          gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported', summary: `${conn.name} 缺少 notion-search 检索工具` });
          continue;
        }
        const sourceKey = `notion:${conn.id}`;
        const cur = ctx.getCursor(sourceKey);
        const overflow: PresetScanCandidate[] = [];
        const hadPending = cur.pendingCandidates.length > 0;
        if (hadPending) {
          pushWithOverflow(cur.pendingCandidates, overflow);
        }
        let cursorToken = cur.cursorValue === 'done' ? '' : cur.cursorValue;
        const collected: Array<Record<string, any>> = [];
        let hasMore = Boolean(cursorToken);
        const shouldSkipFetch = (hadPending && cur.cursorValue === 'done') || candidates.length >= maxTotal;
        try {
          while (!shouldSkipFetch && ctx.canStillRun() && !ctx.overBudget()) {
            const raw = await ctx.duolabase.callConnector(conn.id, 'notion-search', {
              query: '',
              query_type: 'internal',
              ...(cursorToken ? { start_cursor: cursorToken } : {})
            }, 'duolabase_readonly');
            const rows = extractNotionResults(raw);
            collected.push(...rows);
            hasMore = Boolean(raw?.has_more && raw?.next_cursor);
            cursorToken = hasMore ? String(raw.next_cursor) : '';
            if (!hasMore || collected.length >= maxTotal * 2) break;
          }
          const byTitle = new Map<string, Array<{ id: string; title: string; url?: string; lastEdited?: string; sharedVisibility: string }>>();
          for (const page of collected) {
            const id = String(page.id || page.page_id || '');
            if (!id) continue;
            const title = extractNotionTitle(page);
            const norm = normalizeTitle(title);
            const vis = page.public_url ? 'shared' : page.permissions?.shared === false ? 'private' : 'unknown';
            const list = byTitle.get(norm) ?? [];
            list.push({ id, title, url: page.url, lastEdited: page.last_edited_time, sharedVisibility: vis });
            byTitle.set(norm, list);
          }
          const canDeleteRestore = conn.tools.has('notion-delete-pages') && conn.tools.has('notion-restore-pages') && conn.tools.has('notion-fetch');
          const notionCands: PresetScanCandidate[] = [];
          for (const [, group] of byTitle) {
            if (group.length < 2) continue;
            for (const p of group) {
              notionCands.push({
                connectorId: conn.id,
                externalObjectId: p.id,
                ruleKey: 'notion_dup_title',
                evidenceVersion: `${p.lastEdited || 'unknown'}:${group.length}`,
                moduleKind: canDeleteRestore ? 'action_list' : 'digest_list',
                severity: 'medium',
                evidenceLevel: p.sharedVisibility === 'unknown' ? 'inferred' : 'confirmed',
                title: `Notion 疑似重名页面：${p.title}`,
                summary: `索引中存在 ${group.length} 个同名页面（共享权限：${p.sharedVisibility === 'unknown' ? '未知，需人工核对' : p.sharedVisibility}）。仅展示线索，不自动删旧页。`,
                sourceLabel: conn.name,
                details: { pageId: p.id, url: p.url, sharedVisibility: p.sharedVisibility, lastEdited: p.lastEdited, duplicateCount: group.length },
                actions: canDeleteRestore ? [{
                  actionType: 'notion_delete',
                  label: '移入 Notion 回收站（可恢复）',
                  reversible: true,
                  atomicConditional: false,
                  capabilityStatus: 'limited',
                  targetSummary: `${p.title} (${p.id})`,
                  payload: { connectorId: conn.id, pageId: p.id, expectedTitle: p.title, expectedLastEdited: p.lastEdited ?? '' }
                }] : undefined
              });
            }
          }
          pushWithOverflow(notionCands, overflow);
          ctx.saveCursor({
            sourceKey,
            cursorValue: hasMore ? cursorToken : 'done',
            pendingCandidates: overflow,
            coverage: { indexedPages: collected.length, hasMore, remaining: overflow.length }
          });
          gaps.push({
            sourceId: conn.id, sourceLabel: conn.name, kind: 'incomplete_cursor',
            summary: `${conn.name} 为检索索引范围扫描（本次命中 ${collected.length} 篇${hasMore ? '，因预算停于断点' : ''}）；权限状态若未返回则标注未知`
          });
          scannedSources.push(`${conn.name}(${collected.length}页)`);
        } catch (err) {
          gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: classifyConnectorError(err), summary: `${conn.name} 扫描失败：${(err as Error).message}` });
        }
      }
    }

    return {
      candidates,
      gaps,
      coverageSummary: scannedSources.length ? `已覆盖：${scannedSources.join(' · ')}` : '尚未选择本地目录或启用数据源',
      stageAStats: { candidateCount: candidates.length, gapCount: gaps.length }
    };
  },

  async executeAction(ctx: PresetActionContext): Promise<PresetExecOutcome> {
    if (!ctx.canContinue()) return { status: 'failed', error: '助手已停用或撤权' };
    if (ctx.actionType === 'local_archive') {
      const filePath = String(ctx.payload.filePath || '');
      const expectedSha256 = ctx.payload.expectedSha256 ? String(ctx.payload.expectedSha256) : undefined;
      const res = archiveLocalFileReversible({
        filePath,
        authorizedRoots: ctx.instance.config.localDirectories,
        expectedSha256
      });
      if (!res.ok) {
        return res.conflict ? { status: 'conflict', error: res.error } : { status: 'failed', error: res.error };
      }
      return {
        status: 'succeeded',
        beforeState: { originalPath: res.originalPath, expectedSha256: res.sha256, sizeBytes: res.sizeBytes },
        receipt: { archivePath: res.archivePath, originalPath: res.originalPath, sha256: res.sha256, sizeBytes: res.sizeBytes }
      };
    }

    if (ctx.actionType === 'notion_delete') {
      const connectorId = String(ctx.payload.connectorId || ctx.card.connectorId);
      const pageId = String(ctx.payload.pageId || ctx.card.externalObjectId);
      const expectedEdited = String(ctx.payload.expectedLastEdited || '');
      try {
        const fetched = await ctx.duolabase.callConnector(connectorId, 'notion-fetch', { id: pageId }, 'duolabase_readonly');
        const currentEdited = String(fetched?.last_edited_time || '');
        if (expectedEdited && currentEdited && currentEdited !== expectedEdited) {
          return {
            status: 'conflict',
            error: `页面在扫描后已被外部编辑（${currentEdited} != ${expectedEdited}），已中止移入回收站`
          };
        }
      } catch (err) {
        if (isTimeoutError(err)) return { status: 'unknown', error: `执行前复核超时：${(err as Error).message}` };
        return { status: 'failed', error: `执行前读取 Notion 页面失败：${(err as Error).message}` };
      }
      if (!ctx.canContinue()) return { status: 'failed', error: '助手已停用或撤权' };
      try {
        const res = await ctx.duolabase.callConnector(connectorId, 'notion-delete-pages', { page_ids: [pageId] }, 'duolabase_full');
        return {
          status: 'succeeded',
          beforeState: { connectorId, pageId, expectedLastEdited: expectedEdited },
          receipt: { connectorId, pageId, deleted: true, remote: res }
        };
      } catch (err) {
        if (isTimeoutError(err)) {
          return { status: 'unknown', error: `Notion 写入超时结果未知，需先回读核对：${(err as Error).message}` };
        }
        return { status: 'failed', error: (err as Error).message || 'Notion 移入回收站失败' };
      }
    }

    return { status: 'failed', error: `不支持的动作类型: ${ctx.actionType}` };
  },

  async readBackAction(ctx: PresetActionContext): Promise<PresetReadBackOutcome> {
    if (ctx.actionType === 'local_archive') {
      const originalPath = String(ctx.payload.filePath || '');
      const expectedSha = String(ctx.payload.expectedSha256 || '');
      if (fs.existsSync(originalPath)) return { state: 'not_applied', reason: '原文件仍存在于原路径' };
      const resolvedOrig = path.resolve(originalPath);
      const root = ctx.instance.config.localDirectories.find(r => {
        try {
          const realRoot = fs.realpathSync(r);
          const rel = path.relative(realRoot, resolvedOrig);
          return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
        } catch { return false; }
      });
      if (root) {
        const archiveDir = path.join(fs.realpathSync(root), '.duolawork-archive');
        if (fs.existsSync(archiveDir)) {
          for (const f of fs.readdirSync(archiveDir)) {
            if (!f.endsWith(path.basename(originalPath))) continue;
            const full = path.join(archiveDir, f);
            try {
              if (!expectedSha || hashFileStreamSync(full) === expectedSha) {
                return { state: 'applied', receipt: { archivePath: full, originalPath, sha256: expectedSha, recovered: true } };
              }
            } catch { /* Ignore unreadable entry. */ }
          }
        }
      }
      return { state: 'still_unknown', error: '未在原路径或归档目录确认到文件状态' };
    }

    if (ctx.actionType === 'notion_delete') {
      const connectorId = String(ctx.payload.connectorId || ctx.card.connectorId);
      const pageId = String(ctx.payload.pageId || ctx.card.externalObjectId);
      const fetched = await ctx.duolabase.callConnector(connectorId, 'notion-fetch', { id: pageId }, 'duolabase_readonly');
      if (fetched?.archived || fetched?.in_trash) {
        return { state: 'applied', receipt: { connectorId, pageId, deleted: true, recovered: true } };
      }
      return { state: 'not_applied', reason: 'Notion 页面仍处于未删除状态' };
    }

    return { state: 'still_unknown', error: '当前动作类型不支持回读' };
  },

  async rollbackAction(ctx) {
    if (ctx.actionType === 'local_archive') {
      const archivePath = String(ctx.receipt.archivePath || '');
      const originalPath = String(ctx.receipt.originalPath || ctx.payload.filePath || '');
      const res = restoreArchivedLocalFile({
        archivePath,
        originalPath,
        authorizedRoots: ctx.instance.config.localDirectories
      });
      return res.ok ? { ok: true, receipt: res } : { ok: false, error: res.error };
    }
    if (ctx.actionType === 'notion_delete') {
      const connectorId = String(ctx.receipt.connectorId || ctx.payload.connectorId || ctx.card.connectorId);
      const pageId = String(ctx.receipt.pageId || ctx.payload.pageId || ctx.card.externalObjectId);
      const res = await ctx.duolabase.callConnector(connectorId, 'notion-restore-pages', { page_ids: [pageId] }, 'duolabase_full');
      return { ok: true, receipt: { restored: true, pageId, remote: res } };
    }
    return { ok: false, error: '当前动作不支持回滚' };
  }
};
