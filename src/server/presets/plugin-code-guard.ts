import fs from 'node:fs';
import path from 'node:path';
import type { PresetGapNotice } from '../../shared/types.js';
import { redactSecrets } from '../drivers/types.js';
import { getProject } from '../projects.js';
import { buildConnectorCapabilityMatrix, classifyConnectorError } from './capabilities.js';
import { SENSITIVE_LOCAL_FILE_RE } from './local-binary-adapter.js';
import type {
  PresetActionContext,
  PresetConnectorMeta,
  PresetExecOutcome,
  PresetMatePlugin,
  PresetScanCandidate,
  PresetScanContext,
  PresetScanOutput
} from './types.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'release', 'build', 'evidence', '.duolawork-archive', 'out', 'coverage']);
const TEXT_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.sh', '.json', '.yml', '.yaml', '.go', '.rs', '.java', '.kt', '.swift']);

// Dynamically constructed so static regex source does not trigger false self-hits.
const SECRET_RE = new RegExp(
  '(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:api[_-]?key|secret[_-]?key|access[_-]?token)\\s*[:=]\\s*[\'"][A-Za-z0-9_/+=-]{16,}[\'"])',
  'i'
);
const DANGER_RE = /(?:\beval\s*\(|\bnew\s+Function\s*\(|rejectUnauthorized\s*:\s*false)/;
const SANDBOX_BOUNDARY_NOTE = 'Git worktree 与分支隔离仅隔离文件快照，不构成脚本与密钥沙箱；外发或运行前请结合上下文核实。';

function maskSecretLine(line: string): string {
  const masked = line.replace(SECRET_RE, (m) => `${m.slice(0, 4)}***REDACTED***`);
  return redactSecrets(masked, 180);
}

function selectConnectors(ctx: PresetScanContext): PresetConnectorMeta[] {
  const ids = new Set(ctx.instance.config.connectorIds);
  return ids.size > 0
    ? ctx.connectors.filter(c => ids.has(c.id))
    : ctx.connectors.filter(c => c.status === 'active');
}

export const codeGuardPlugin: PresetMatePlugin = {
  manifest: {
    id: 'code-guard',
    version: '1.0.0',
    title: '代码安全与仓库守卫',
    titleEn: 'Code Guard',
    description: '按项目绑定目录巡检硬编码密钥（全脱敏）、高危执行模式与大体积文件；不修改代码，不绕过沙箱边界。',
    scope: 'project',
    defaultModuleTitles: {
      metrics: '安全边界与扫描概览',
      actionList: '高危线索与边界复核',
      digestList: '仓库膨胀与待办密度摘要'
    },
    supportedServices: ['github-mcp'],
    supportsLocalDirectories: false
  },

  probeCapabilities({ config, connectors, projectRoot }) {
    return buildConnectorCapabilityMatrix({ presetId: 'code-guard', config, connectors, projectRoot });
  },

  async scanStageA(ctx: PresetScanContext): Promise<PresetScanOutput> {
    const candidates: PresetScanCandidate[] = [];
    const gaps: PresetGapNotice[] = [];
    const project = ctx.instance.projectId ? getProject(ctx.db, ctx.instance.projectId) : null;
    const root = project?.workspaceRoot;

    if (!root || !fs.existsSync(root)) {
      gaps.push({
        sourceId: 'project_workspace',
        sourceLabel: '项目工作区',
        kind: 'unsupported',
        summary: '当前项目未绑定可访问的本地工作目录，请先配置工作区后再巡检'
      });
      return { candidates, gaps, coverageSummary: '未绑定有效项目工作区', stageAStats: { filesScanned: 0 } };
    }

    const realRoot = fs.realpathSync(root);
    const maxTotal = Math.max(1, ctx.budget.maxItems);
    const sourceKey = `workspace:${realRoot}`;
    const cur = ctx.getCursor(sourceKey);
    const overflow: PresetScanCandidate[] = [];
    const pushWithOverflow = (list: PresetScanCandidate[]) => {
      for (const item of list) {
        if (candidates.length < maxTotal) candidates.push(item);
        else overflow.push(item);
      }
    };

    if (cur.pendingCandidates.length > 0) {
      pushWithOverflow(cur.pendingCandidates);
      ctx.saveCursor({
        sourceKey,
        cursorValue: overflow.length > 0 ? 'partial' : 'done',
        pendingCandidates: overflow,
        coverage: { ...cur.coverage, resumedAt: new Date().toISOString(), remaining: overflow.length }
      });
      if (overflow.length > 0) {
        gaps.push({ sourceId: 'project_workspace', sourceLabel: '项目工作区', kind: 'incomplete_cursor', summary: `受预算限制，尚余 ${overflow.length} 条代码线索待续扫` });
      }
      return {
        candidates,
        gaps,
        coverageSummary: `项目目录断点续扫：本次输出 ${candidates.length} 条`,
        stageAStats: { resumed: true, candidateCount: candidates.length }
      };
    }

    const deadline = Date.now() + Math.min(ctx.budget.deadlineMs, 15_000);
    const maxFiles = Math.max(50, Math.min(ctx.budget.maxItems * 25, 2500));
    let filesScanned = 0;
    let truncated = false;
    const found: PresetScanCandidate[] = [];
    const stack = [realRoot];

    while (stack.length > 0) {
      if (!ctx.canStillRun() || Date.now() >= deadline || filesScanned >= maxFiles) {
        truncated = true;
        break;
      }
      const dir = stack.pop()!;
      let items: fs.Dirent[];
      try { items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
      catch { continue; }

      for (const item of items) {
        if (SKIP_DIRS.has(item.name) || item.isSymbolicLink()) continue;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          if (!item.name.startsWith('.') || item.name === '.github') stack.push(full);
          continue;
        }
        if (!item.isFile()) continue;
        filesScanned++;
        const rel = path.relative(realRoot, full).replace(/\\/g, '/');

        // Security rule: NEVER read sensitive files — record masked path warning only!
        if (SENSITIVE_LOCAL_FILE_RE.test(rel)) {
          found.push({
            connectorId: 'project_workspace',
            externalObjectId: `sensitive:${rel}`,
            ruleKey: 'sensitive_file_present',
            evidenceVersion: '1',
            moduleKind: 'action_list',
            severity: 'high',
            evidenceLevel: 'static_hit',
            title: `敏感密钥/凭证文件出现在工作区：${path.basename(rel)}`,
            summary: `路径 ${rel} 命中敏感文件规则（已跳过内容读取，绝不写入摘要或发送模型）。${SANDBOX_BOUNDARY_NOTE}`,
            sourceLabel: '项目工作区',
            details: { relPath: rel, sandboxBoundary: SANDBOX_BOUNDARY_NOTE },
            actions: [{
              actionType: 'acknowledge_review',
              label: '确认已核查 .gitignore / 隔离状态',
              reversible: false,
              atomicConditional: false,
              capabilityStatus: 'available',
              targetSummary: rel,
              payload: { relPath: rel }
            }]
          });
          continue;
        }

        let stat: fs.Stats;
        try { stat = fs.lstatSync(full); } catch { continue; }
        if (!stat.isFile() || stat.isSymbolicLink()) continue;

        if (stat.size >= 5 * 1024 * 1024) {
          found.push({
            connectorId: 'project_workspace',
            externalObjectId: `bloat:${rel}`,
            ruleKey: 'repo_large_file',
            evidenceVersion: String(stat.size),
            moduleKind: 'digest_list',
            severity: 'low',
            evidenceLevel: 'inferred',
            title: `仓库大文件 (${(stat.size / (1024 * 1024)).toFixed(1)} MB)：${rel}`,
            summary: `文件体积较大，若为编译产物建议加入 .gitignore 或迁移到发布制品。`,
            sourceLabel: '项目工作区',
            details: { relPath: rel, sizeBytes: stat.size }
          });
          continue;
        }

        const ext = path.extname(item.name).toLowerCase();
        if (!TEXT_EXTS.has(ext) || stat.size > 512 * 1024) continue;

        let text = '';
        try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
        const lines = text.split(/\r?\n/);
        let todoCount = 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (/\b(?:TODO|FIXME)\b/.test(line)) todoCount++;
          if (SECRET_RE.test(line)) {
            found.push({
              connectorId: 'project_workspace',
              externalObjectId: `secret:${rel}:${i + 1}`,
              ruleKey: 'static_secret_hit',
              evidenceVersion: String(stat.mtimeMs),
              moduleKind: 'action_list',
              severity: 'high',
              evidenceLevel: 'static_hit',
              title: `疑似硬编码密钥命中：${rel}:${i + 1}`,
              summary: `脱敏片段：${maskSecretLine(line.trim())} · 请排查是否应迁入 DuolaBase 凭证库或环境变量。${SANDBOX_BOUNDARY_NOTE}`,
              sourceLabel: '项目工作区',
              details: { relPath: rel, line: i + 1, maskedSnippet: '***REDACTED***', sandboxBoundary: SANDBOX_BOUNDARY_NOTE },
              actions: [{
                actionType: 'acknowledge_review',
                label: '标记已核查脱敏',
                reversible: false,
                atomicConditional: false,
                capabilityStatus: 'available',
                targetSummary: `${rel}:${i + 1}`,
                payload: { relPath: rel, line: i + 1 }
              }]
            });
          } else if (DANGER_RE.test(line) && !rel.startsWith('tests/')) {
            found.push({
              connectorId: 'project_workspace',
              externalObjectId: `danger:${rel}:${i + 1}`,
              ruleKey: 'dangerous_code_pattern',
              evidenceVersion: String(stat.mtimeMs),
              moduleKind: 'action_list',
              severity: 'medium',
              evidenceLevel: 'context_check',
              title: `高危执行/TLS 模式需上下文核对：${rel}:${i + 1}`,
              summary: `${redactSecrets(line.trim(), 120)} · ${SANDBOX_BOUNDARY_NOTE}`,
              sourceLabel: '项目工作区',
              details: { relPath: rel, line: i + 1, sandboxBoundary: SANDBOX_BOUNDARY_NOTE },
              actions: [{
                actionType: 'acknowledge_review',
                label: '确认可控/已知风险',
                reversible: false,
                atomicConditional: false,
                capabilityStatus: 'available',
                targetSummary: `${rel}:${i + 1}`,
                payload: { relPath: rel, line: i + 1 }
              }]
            });
          }
        }
        if (todoCount >= 6) {
          found.push({
            connectorId: 'project_workspace',
            externalObjectId: `todo:${rel}`,
            ruleKey: 'repo_todo_density',
            evidenceVersion: String(todoCount),
            moduleKind: 'digest_list',
            severity: 'low',
            evidenceLevel: 'inferred',
            title: `待办密度偏高 (${todoCount} 处 TODO/FIXME)：${rel}`,
            summary: `文件内集中存在 ${todoCount} 处历史 TODO/FIXME，建议排期清理。`,
            sourceLabel: '项目工作区',
            details: { relPath: rel, todoCount }
          });
        }
        if (filesScanned >= maxFiles || Date.now() >= deadline) { truncated = true; break; }
      }
    }

    pushWithOverflow(found);
    ctx.saveCursor({
      sourceKey,
      cursorValue: truncated || overflow.length > 0 ? 'partial' : 'done',
      pendingCandidates: overflow,
      coverage: { root: realRoot, filesScanned, truncated, remaining: overflow.length }
    });
    if (truncated || overflow.length > 0) {
      gaps.push({
        sourceId: 'project_workspace', sourceLabel: '项目工作区', kind: 'incomplete_cursor',
        summary: `受扫描预算限制，已扫 ${filesScanned} 个文件${overflow.length ? `，尚余 ${overflow.length} 条待下轮续出` : ''}`
      });
    }

    // Optional read-only GitHub MCP metadata check when selected
    for (const conn of selectConnectors(ctx)) {
      if (conn.service !== 'github-mcp') continue;
      if (conn.error || conn.status !== 'active') {
        gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: conn.error ? classifyConnectorError(conn.error) : 'unsupported', summary: `${conn.name} 当前不可用` });
      }
    }

    return {
      candidates,
      gaps,
      coverageSummary: `项目 ${project?.title || path.basename(realRoot)}：已扫 ${filesScanned} 个文件（敏感文件零读取、密钥全脱敏）`,
      stageAStats: { filesScanned, candidateCount: candidates.length, overflowCount: overflow.length }
    };
  },

  async executeAction(ctx: PresetActionContext): Promise<PresetExecOutcome> {
    if (!ctx.canContinue()) return { status: 'failed', error: '助手已停用或撤权' };
    if (ctx.actionType === 'acknowledge_review') {
      return {
        status: 'succeeded',
        resolveCard: true,
        beforeState: { state: 'open' },
        receipt: { acknowledgedAt: new Date().toISOString(), relPath: ctx.payload.relPath ?? null }
      };
    }
    return { status: 'failed', error: `Code Guard 仅支持只读复核动作: ${ctx.actionType}` };
  }
};
