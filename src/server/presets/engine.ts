import { createHash, randomUUID } from 'node:crypto';
import type {
  PresetMateAutoRuleRecord,
  PresetMateCardRecord,
  PresetMateConfig,
  PresetMateDashboardView,
  PresetMateInstanceRecord,
  PresetMateManifest,
  PresetCapabilityEntry,
  PresetGapNotice,
  ToolPolicy
} from '../../shared/types.js';
import type { DuolaWorkDatabase } from '../db.js';
import { getProject } from '../projects.js';
import type { ThreadEngine } from '../threads.js';
import type { SpaceStore } from '../space.js';
import type { DuolaBaseClient } from '../duolabase-client.js';
import type { Notifications } from '../notifications.js';
import { AuthSandbox } from '../auth-sandbox.js';
import { redactSecrets } from '../drivers/types.js';
import { classifyConnectorError, normalizeConnectorRows, normalizeDiscoveredTools } from './capabilities.js';
import { unwrapConnectorResult } from './connector-results.js';
import type {
  PresetActionContext,
  PresetConnectorMeta,
  PresetCursorState,
  PresetDuolaBasePort,
  PresetMatePlugin,
  PresetScanBudget,
  PresetScanCandidate
} from './types.js';

export const PERSONAL_GLOBAL_PROJECT_ID = '__personal_global__';

const PRESET_UI_LABELS: Record<string, string> = {
  confirmed: '已核实', inferred: '推断', unknown: '未知', static_hit: '静态命中', context_check: '核对', reproduced: '已复现',
  active: '正常', paused: '随项目暂停', disabled: '停用', auth_required: '连接待检查', degraded: '连接暂不可用',
  available: '可用', readonly: '只读', limited: '受限', unsupported: '待补齐', offline: '离线'
};

const parseJson = <T>(raw: unknown, fallback: T): T => {
  try { return JSON.parse(String(raw ?? '')) as T; } catch { return fallback; }
};

const scrub = <T>(val: T): T => {
  const txt = redactSecrets(JSON.stringify(val));
  try { return JSON.parse(txt) as T; } catch { return val; }
};

function defaultConfig(partial?: Partial<PresetMateConfig>): PresetMateConfig {
  return {
    enabled: partial?.enabled !== false,
    connectorIds: Array.isArray(partial?.connectorIds) ? partial!.connectorIds.map(String) : [],
    localDirectories: Array.isArray(partial?.localDirectories) ? partial!.localDirectories.map(String) : [],
    lookbackDays: Math.max(7, Math.min(365, Number(partial?.lookbackDays) || 90)),
    intervalMinutes: Math.max(5, Math.min(1440, Number(partial?.intervalMinutes) || 60)),
    collapsed: Boolean(partial?.collapsed),
    collapsedModules: partial?.collapsedModules && typeof partial.collapsedModules === 'object' ? partial.collapsedModules : {}
  };
}

/**
 * Modular Official Preset Mate platform implementing Contracts 1-6 (E1-E12).
 * Zero concrete plugin business logic lives in this core engine.
 */
export class PresetMateEngine {
  private readonly plugins = new Map<string, PresetMatePlugin>();
  private readonly runningInstances = new Set<string>();
  private readonly sandbox: AuthSandbox;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  public onChanged?: (instance: PresetMateInstanceRecord) => void;
  public defaultScanBudget: PresetScanBudget = {
    maxItems: 200,
    maxBytes: 2 * 1024 * 1024,
    maxToolCalls: 40,
    deadlineMs: 25_000
  };

  constructor(
    private readonly db: DuolaWorkDatabase,
    private readonly threads: ThreadEngine,
    private readonly space: SpaceStore,
    private readonly duolabase: DuolaBaseClient,
    private readonly notifications?: Notifications
  ) {
    this.sandbox = new AuthSandbox(db);
  }

  public register(plugin: PresetMatePlugin): void {
    this.plugins.set(plugin.manifest.id, plugin);
  }

  public listManifests(): PresetMateManifest[] {
    return [...this.plugins.values()].map(p => p.manifest);
  }

  public getManifest(presetId: string): PresetMateManifest | null {
    return this.plugins.get(presetId)?.manifest ?? null;
  }

  public start(intervalMs = 60_000): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => { void this.tick().catch(() => {}); }, intervalMs);
    this.timer.unref();
  }

  public close(): void {
    this.closed = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  public pauseProjectInstances(projectId: string): void {
    const now = new Date().toISOString();
    const rows = this.db.sqlite.prepare("SELECT * FROM v2_preset_mates WHERE scope='project' AND project_id=? AND status='active'")
      .all(projectId) as Array<Record<string, any>>;
    if (!rows.length) return;
    this.db.sqlite.prepare("UPDATE v2_preset_mates SET status='paused', updated_at=? WHERE scope='project' AND project_id=? AND status='active'")
      .run(now, projectId);
    for (const row of rows) this.notifyChanged(this.mapInstance(row));
  }

  public listInstances(filter?: { scope?: string; projectId?: string }): PresetMateInstanceRecord[] {
    let sql = 'SELECT * FROM v2_preset_mates';
    const clauses: string[] = [];
    const args: string[] = [];
    if (filter?.scope) { clauses.push('scope=?'); args.push(filter.scope); }
    if (filter?.projectId) { clauses.push('project_id=?'); args.push(filter.projectId); }
    if (clauses.length) sql += ' WHERE ' + clauses.join(' AND ');
    sql += ' ORDER BY created_at';
    return (this.db.sqlite.prepare(sql).all(...args) as Array<Record<string, any>>).map(r => this.mapInstance(r));
  }

  public getInstance(id: string): PresetMateInstanceRecord | null {
    const row = this.db.sqlite.prepare('SELECT * FROM v2_preset_mates WHERE id=?').get(id) as Record<string, any> | undefined;
    return row ? this.mapInstance(row) : null;
  }

  public enableInstance(input: {
    presetId: string;
    projectId?: string | null;
    title?: string;
    config?: Partial<PresetMateConfig>;
  }): PresetMateInstanceRecord {
    const plugin = this.plugins.get(input.presetId);
    if (!plugin) throw new Error(`未知预设助手类型: ${input.presetId}`);
    const scope = plugin.manifest.scope;
    const projectId = scope === 'personal_global' ? PERSONAL_GLOBAL_PROJECT_ID : (input.projectId || 'default');
    const existing = this.db.sqlite.prepare('SELECT * FROM v2_preset_mates WHERE scope=? AND preset_id=? AND project_id IS ?')
      .get(scope, plugin.manifest.id, projectId) as Record<string, any> | undefined;
    const now = new Date().toISOString();

    if (existing) {
      const merged = defaultConfig({ ...parseJson(existing.config_json, {}), ...input.config, enabled: true });
      const title = input.title?.trim() || existing.title;
      const threadId = existing.thread_id && this.threads.getThread(existing.thread_id)
        ? existing.thread_id : this.ensureAssistantThread(plugin.manifest, projectId, title);
      this.db.sqlite.prepare("UPDATE v2_preset_mates SET status='active', title=?, config_json=?, thread_id=?, updated_at=? WHERE id=?")
        .run(title, JSON.stringify(merged), threadId, now, existing.id);
      const updated = this.getInstance(existing.id)!;
      this.notifyChanged(updated);
      return updated;
    }

    const id = 'pmate_' + randomUUID().slice(0, 12);
    const title = input.title?.trim() || plugin.manifest.title;
    const config = defaultConfig(input.config);
    const threadId = this.ensureAssistantThread(plugin.manifest, projectId, title);
    this.db.sqlite.prepare(`
      INSERT INTO v2_preset_mates (id, preset_id, title, scope, project_id, thread_id, status, config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(id, plugin.manifest.id, title, scope, projectId, threadId, JSON.stringify(config), now, now);
    const created = this.getInstance(id)!;
    this.notifyChanged(created);
    return created;
  }

  public updateInstanceConfig(instanceId: string, patch: {
    status?: PresetMateInstanceRecord['status'];
    title?: string;
    config?: Partial<PresetMateConfig>;
  }): PresetMateInstanceRecord {
    const cur = this.getInstance(instanceId);
    if (!cur) throw Object.assign(new Error('预设助手实例不存在'), { statusCode: 404 });
    const nextConfig = patch.config ? defaultConfig({ ...cur.config, ...patch.config,
      collapsedModules: { ...cur.config.collapsedModules, ...(patch.config.collapsedModules ?? {}) } }) : cur.config;
    const nextStatus = patch.config?.enabled === false ? 'disabled'
      : patch.config?.enabled === true && cur.status === 'disabled' ? 'active'
      : patch.status ?? cur.status;
    const nextTitle = patch.title?.trim() || cur.title;
    this.db.sqlite.prepare('UPDATE v2_preset_mates SET title=?, status=?, config_json=?, updated_at=? WHERE id=?')
      .run(nextTitle, nextStatus, JSON.stringify(nextConfig), new Date().toISOString(), instanceId);
    const updated = this.getInstance(instanceId)!;
    this.notifyChanged(updated);
    return updated;
  }

  public async probeCapabilities(input: {
    presetId: string;
    config?: Partial<PresetMateConfig>;
    projectId?: string | null;
  }): Promise<{ capabilities: PresetCapabilityEntry[]; gaps: PresetGapNotice[]; connectors: PresetConnectorMeta[] }> {
    const plugin = this.plugins.get(input.presetId);
    if (!plugin) throw new Error(`未知预设助手: ${input.presetId}`);
    const port = this.connectorPort('duolabase_readonly', plugin.manifest.supportedServices);
    const connectors = await port.listConnectors();
    const projectRoot = input.projectId ? getProject(this.db, input.projectId)?.workspaceRoot ?? null : null;
    const res = plugin.probeCapabilities({ config: defaultConfig(input.config), connectors, projectRoot });
    return { ...res, connectors };
  }

  public async getDashboard(instanceId: string): Promise<PresetMateDashboardView> {
    const instance = this.getInstance(instanceId);
    if (!instance) throw Object.assign(new Error('预设助手实例不存在'), { statusCode: 404 });
    const plugin = this.plugins.get(instance.presetId);
    if (!plugin) throw new Error(`预设插件未注册: ${instance.presetId}`);

    let capabilities: PresetCapabilityEntry[] = [];
    let gaps: PresetGapNotice[] = [];
    let connectors: PresetConnectorMeta[] = [];
    try {
      connectors = await this.connectorPort('duolabase_readonly', plugin.manifest.supportedServices).listConnectors();
      const probed = plugin.probeCapabilities({
        config: instance.config,
        connectors,
        projectRoot: this.projectRootFor(instance)
      });
      capabilities = probed.capabilities;
      gaps = probed.gaps;
    } catch (error) {
      gaps = [{sourceId: 'duolabase', sourceLabel: '已有连接', kind: classifyConnectorError(error), summary: redactSecrets((error as Error).message)}];
    }

    const latestRun = this.db.sqlite.prepare('SELECT gaps_json FROM v2_preset_runs WHERE instance_id=? ORDER BY run_seq DESC LIMIT 1')
      .get(instanceId) as { gaps_json?: string } | undefined;
    const runGaps = parseJson<PresetGapNotice[]>(latestRun?.gaps_json, []);
    const allGaps = [...gaps];
    for (const g of runGaps) {
      if (!allGaps.some(x => x.sourceId === g.sourceId && x.kind === g.kind)) allGaps.push(g);
    }

    const cards = this.loadCards(instanceId);
    const actionCards = cards.filter(c => c.moduleKind === 'action_list' && c.state !== 'ignored' && c.state !== 'archived');
    const digestCards = cards.filter(c => c.moduleKind === 'digest_list' && c.state !== 'ignored' && c.state !== 'archived');
    const pendingRow = this.db.sqlite.prepare('SELECT source_key, pending_candidates_json, coverage_json FROM v2_preset_cursors WHERE instance_id=?')
      .all(instanceId) as Array<{ source_key: string; pending_candidates_json: string; coverage_json: string }>;
    const pendingCandidatesCount = pendingRow.reduce((sum, r) => sum + parseJson<unknown[]>(r.pending_candidates_json, []).length, 0);
    const autoRules = this.listAutoRules(instanceId);
    const openActions = actionCards.filter(c => c.state === 'open' || c.state === 'conflict').length;
    const runningOrUnknown = actionCards.reduce((n, c) => n + c.actions.filter(a => a.status === 'running' || a.status === 'unknown').length, 0);
    const continuationSources = new Set(runGaps.filter(g => g.kind === 'incomplete_cursor').map(g => g.sourceId));
    const issues = allGaps.filter(g => ['auth_required', 'offline', 'rate_limited'].includes(g.kind));
    for (const row of pendingRow) {
      const coverage = parseJson<Record<string, any>>(row.coverage_json, {});
      if (coverage.hasMore || parseJson<unknown[]>(row.pending_candidates_json, []).length) continuationSources.add(row.source_key.split(':').slice(1).join(':') || row.source_key);
    }
    for (const issue of issues) continuationSources.delete(issue.sourceId);
    const sources = connectors.filter(c => plugin.manifest.supportedServices.includes(c.service) &&
      (!instance.config.connectorIds.length ? c.status === 'active' : instance.config.connectorIds.includes(c.id))).map(c => {
      const row = pendingRow.find(r => r.source_key.endsWith(':' + c.id));
      const coverage = parseJson<Record<string, any>>(row?.coverage_json, {});
      const canRead = capabilities.some(cap => cap.connectorId === c.id && ['available', 'readonly', 'limited'].includes(cap.status));
      return {id: c.id, name: c.name, service: c.service,
        state: (c.status !== 'active' ? 'disabled' : c.error || issues.some(g => g.sourceId === c.id) ? 'unavailable' : canRead ? 'ready' : 'unsupported') as 'ready' | 'unavailable' | 'unsupported' | 'disabled',
        checkedCount: Number(coverage.fetchedCount) || 0, hasMore: Boolean(coverage.hasMore),
        detail: c.service === 'google-gmail' ? '邮件摘要与订阅提醒；当前不提供自动归档' : c.service === 'netease-163-mail' ? '重要邮件与订阅提醒，可标记已读或星标' : canRead ? '使用已有连接检查内容' : '此连接暂未提供本看板的汇总能力',
        detailEn: c.service === 'google-gmail' ? 'Mail summaries and billing reminders; no automatic archiving' : c.service === 'netease-163-mail' ? 'Mail summaries, billing reminders and read/star flags' : canRead ? 'Checks content with saved connections' : 'Summaries are not supported here yet'};
    });

    return {
      instance,
      manifest: plugin.manifest,
      metrics: [
        { key: 'total', label: '发现线索', value: actionCards.length + digestCards.length },
        { key: 'open', label: '待你核对', value: openActions, tone: openActions > 0 ? 'warn' : 'neutral' },
        { key: 'inflight', label: '处理中 / 待核对结果', value: runningOrUnknown, tone: runningOrUnknown > 0 ? 'warn' : 'neutral' },
        { key: 'backlog', label: '后台继续检查', value: continuationSources.size, tone: 'neutral' },
        ...(issues.length ? [{key: 'connection_issues', label: '暂未完成连接检查', value: new Set(issues.map(g => g.sourceId)).size, tone: 'warn' as const}] : [])
      ],
      actionCards,
      digestCards,
      digestDefaultVisible: 5,
      digestTotalCount: digestCards.length,
      capabilities,
      gaps: allGaps,
      autoRules,
      pendingCandidatesCount,
      sources,
      checking: this.runningInstances.has(instanceId),
      labels: instance.presetId === 'inbox-signal' ? {...PRESET_UI_LABELS, confirmed:'明确线索', inferred:'待核对', unknown:'待核对'} : PRESET_UI_LABELS
    };
  }

  public async scanNow(instanceId: string, triggerKind: 'manual' | 'cron' | 'enable' = 'manual', budgetOverride?: Partial<PresetScanBudget>) {
    const instance = this.getInstance(instanceId);
    if (!instance) throw new Error('预设助手实例不存在');
    const plugin = this.plugins.get(instance.presetId);
    if (!plugin) throw new Error(`预设插件未注册: ${instance.presetId}`);
    if (instance.status === 'disabled' || instance.status === 'paused' || !instance.config.enabled) {
      throw Object.assign(new Error('预设助手当前已停用或随项目归档暂停'), { statusCode: 409 });
    }
    if (this.runningInstances.has(instanceId)) {
      return { skipped: true, reason: 'already_running' };
    }

    this.runningInstances.add(instanceId);
    const startedAt = new Date().toISOString();
    const runId = 'prun_' + randomUUID().slice(0, 12);
    const runSeq = this.db.inTransaction(() => {
      const cur = this.db.sqlite.prepare('SELECT run_seq FROM v2_preset_mates WHERE id=?').get(instanceId) as { run_seq: number };
      const nextSeq = (cur?.run_seq ?? 0) + 1;
      this.db.sqlite.prepare('UPDATE v2_preset_mates SET run_seq=?, last_run_at=?, updated_at=? WHERE id=?').run(nextSeq, startedAt, startedAt, instanceId);
      this.db.sqlite.prepare(`
        INSERT INTO v2_preset_runs (id, instance_id, trigger_kind, run_seq, status, started_at)
        VALUES (?, ?, ?, ?, 'running', ?)
      `).run(runId, instanceId, triggerKind, nextSeq, startedAt);
      return nextSeq;
    });

    try {
      const budget: PresetScanBudget = { ...this.defaultScanBudget, ...budgetOverride };
      const port = this.connectorPort('duolabase_readonly', plugin.manifest.supportedServices);
      let connectors: PresetConnectorMeta[] = [];
      const extraGaps: PresetGapNotice[] = [];
      try {
        connectors = await port.listConnectors();
      } catch (err) {
        extraGaps.push({
          sourceId: 'duolabase', sourceLabel: 'DuolaBase', kind: classifyConnectorError(err),
          summary: (err as Error).message
        });
      }

      const deadline = Date.now() + budget.deadlineMs;
      let toolCallsUsed = 0;
      let bytesRead = 0;
      const guardedPort: PresetDuolaBasePort = {
        listConnectors: () => port.listConnectors(),
        discoverConnectorTools: (cid) => port.discoverConnectorTools(cid),
        callConnector: async (cid, toolName, args, _policy) => {
          toolCallsUsed++;
          // Stage A scanning MUST enforce read-only sandbox policy at all times (Contract 1 / E3)!
          const result = await port.callConnector(cid, toolName, args, 'duolabase_readonly');
          bytesRead += Buffer.byteLength(JSON.stringify(result ?? ''));
          return result;
        }
      };

      const scanOut = await plugin.scanStageA({
        instance: this.getInstance(instanceId)!,
        db: this.db,
        space: this.space,
        duolabase: guardedPort,
        connectors,
        budget,
        get toolCallsUsed() { return toolCallsUsed; },
        get bytesRead() { return bytesRead; },
        overBudget: () => Date.now() >= deadline || toolCallsUsed >= budget.maxToolCalls || bytesRead >= budget.maxBytes,
        canStillRun: () => {
          const fresh = this.getInstance(instanceId);
          return !this.closed && Boolean(fresh && fresh.status !== 'disabled' && fresh.status !== 'paused' && fresh.config.enabled);
        },
        getCursor: (sourceKey) => {
          const row = this.db.sqlite.prepare('SELECT * FROM v2_preset_cursors WHERE instance_id=? AND source_key=?')
            .get(instanceId, sourceKey) as Record<string, any> | undefined;
          return {
            sourceKey,
            cursorValue: row?.cursor_value ?? '',
            pendingCandidates: parseJson(row?.pending_candidates_json, []),
            coverage: parseJson(row?.coverage_json, {})
          };
        },
        saveCursor: (state) => {
          this.db.sqlite.prepare(`
            INSERT INTO v2_preset_cursors (instance_id, source_key, cursor_value, pending_candidates_json, coverage_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(instance_id, source_key) DO UPDATE SET
              cursor_value=excluded.cursor_value, pending_candidates_json=excluded.pending_candidates_json,
              coverage_json=excluded.coverage_json, updated_at=excluded.updated_at
          `).run(instanceId, state.sourceKey, state.cursorValue, JSON.stringify(scrub(state.pendingCandidates)),
            JSON.stringify(state.coverage), new Date().toISOString());
        }
      });

      const mergedGaps = [...extraGaps, ...scanOut.gaps];
      // Guard E6: Never let a stale run overwrite newer state if a newer runSeq started meanwhile.
      const currentRow = this.db.sqlite.prepare('SELECT run_seq FROM v2_preset_mates WHERE id=?').get(instanceId) as { run_seq: number };
      if (currentRow.run_seq !== runSeq) {
        this.db.sqlite.prepare("UPDATE v2_preset_runs SET status='superseded', finished_at=? WHERE id=?")
          .run(new Date().toISOString(), runId);
        return { skipped: true, reason: 'superseded_by_newer_run', runSeq };
      }

      const persistedCount = this.persistCandidates(instanceId, plugin.manifest.version, runSeq, scanOut.candidates);
      const finishedAt = new Date().toISOString();
      const hasAuthGap = mergedGaps.some(g => g.kind === 'auth_required');
      const hasOtherGap = mergedGaps.some(g => g.kind === 'offline' || g.kind === 'rate_limited');
      const nextStatus = hasAuthGap ? 'auth_required' : hasOtherGap ? 'degraded' : 'active';

      this.db.inTransaction(() => {
        this.db.sqlite.prepare(`
          UPDATE v2_preset_runs SET status='completed', stage_a_stats_json=?, gaps_json=?, finished_at=? WHERE id=?
        `).run(JSON.stringify({ ...scanOut.stageAStats, persistedCount, toolCallsUsed, bytesRead }), JSON.stringify(mergedGaps), finishedAt, runId);
        this.db.sqlite.prepare(`
          UPDATE v2_preset_mates SET status=?, last_success_at=?, last_error=NULL, coverage_summary=?, updated_at=? WHERE id=?
        `).run(nextStatus, finishedAt, scanOut.coverageSummary, finishedAt, instanceId);
      });

      const updated = this.getInstance(instanceId)!;
      this.notifyChanged(updated);
      this.maybeNotifyHighPriority(updated, scanOut.candidates, mergedGaps);
      return { skipped: false, runId, runSeq, persistedCount, gaps: mergedGaps };
    } catch (err) {
      const msg = redactSecrets((err as Error).message || '巡检失败');
      const finishedAt = new Date().toISOString();
      const kind = classifyConnectorError(msg);
      this.db.sqlite.prepare("UPDATE v2_preset_runs SET status='failed', error=?, finished_at=? WHERE id=?")
        .run(msg, finishedAt, runId);
      const currentRow = this.db.sqlite.prepare('SELECT run_seq FROM v2_preset_mates WHERE id=?').get(instanceId) as { run_seq: number } | undefined;
      if (currentRow?.run_seq === runSeq) {
        this.db.sqlite.prepare("UPDATE v2_preset_mates SET status=?, last_error=?, updated_at=? WHERE id=?")
          .run(kind === 'auth_required' ? 'auth_required' : 'degraded', msg, finishedAt, instanceId);
        this.notifyChanged(this.getInstance(instanceId)!);
      }
      throw err;
    } finally {
      this.runningInstances.delete(instanceId);
    }
  }

  public async tick(now = Date.now()): Promise<void> {
    if (this.closed) return;
    for (const inst of this.listInstances()) {
      if (inst.status === 'disabled' || inst.status === 'paused' || !inst.config.enabled) continue;
      if (inst.scope === 'project' && inst.projectId && getProject(this.db, inst.projectId)?.archived) {
        this.pauseProjectInstances(inst.projectId);
        continue;
      }
      const lastMs = inst.lastRunAt ? Date.parse(inst.lastRunAt) : 0;
      if (now - lastMs >= inst.config.intervalMinutes * 60_000) {
        await this.scanNow(inst.id, 'cron').catch(() => {});
      }
    }
  }

  public ignoreCard(instanceId: string, cardId: string): PresetMateDashboardView {
    const res = this.db.sqlite.prepare("UPDATE v2_preset_cards SET state='ignored', updated_at=? WHERE id=? AND instance_id=?")
      .run(new Date().toISOString(), cardId, instanceId);
    if (!res.changes) throw Object.assign(new Error('卡片不存在'), { statusCode: 404 });
    const inst = this.getInstance(instanceId);
    if (inst) this.notifyChanged(inst);
    return this.syncDashboardSnapshot(instanceId);
  }

  public createAutoRule(instanceId: string, input: { connectorId: string; actionType: string; ruleKey: string; label: string }): PresetMateAutoRuleRecord {
    const inst = this.getInstance(instanceId);
    const plugin = inst && this.plugins.get(inst.presetId);
    if (!inst || !plugin) throw new Error('预设助手不存在');
    const id = 'prule_' + randomUUID().slice(0, 10);
    const now = new Date().toISOString();
    this.db.sqlite.prepare(`
      INSERT INTO v2_preset_auto_rules (id, instance_id, connector_id, action_type, rule_key, label, enabled, preset_version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(instance_id, connector_id, action_type, rule_key) DO UPDATE SET enabled=1, label=excluded.label
    `).run(id, instanceId, input.connectorId, input.actionType, input.ruleKey, input.label, plugin.manifest.version, now);
    this.notifyChanged(inst);
    return this.listAutoRules(instanceId).find(r => r.connectorId === input.connectorId && r.actionType === input.actionType && r.ruleKey === input.ruleKey)!;
  }

  public toggleAutoRule(instanceId: string, ruleId: string, enabled: boolean): PresetMateAutoRuleRecord[] {
    this.db.sqlite.prepare('UPDATE v2_preset_auto_rules SET enabled=? WHERE id=? AND instance_id=?').run(enabled ? 1 : 0, ruleId, instanceId);
    const inst = this.getInstance(instanceId);
    if (inst) this.notifyChanged(inst);
    return this.listAutoRules(instanceId);
  }

  public listAutoRules(instanceId: string): PresetMateAutoRuleRecord[] {
    const rows = this.db.sqlite.prepare('SELECT * FROM v2_preset_auto_rules WHERE instance_id=? ORDER BY created_at')
      .all(instanceId) as Array<Record<string, any>>;
    return rows.map(r => ({
      id: r.id, instanceId: r.instance_id, connectorId: r.connector_id, actionType: r.action_type,
      ruleKey: r.rule_key, label: r.label, enabled: Boolean(r.enabled), presetVersion: r.preset_version, createdAt: r.created_at
    }));
  }

  public async executeAction(instanceId: string, actionId: string, idempotencyKey?: string) {
    const row = this.db.sqlite.prepare('SELECT * FROM v2_preset_actions WHERE id=? AND instance_id=?').get(actionId, instanceId) as Record<string, any> | undefined;
    if (!row) throw Object.assign(new Error('动作不存在'), { statusCode: 404 });
    const inst = this.getInstance(instanceId);
    const plugin = inst && this.plugins.get(inst.presetId);
    if (!inst || !plugin) throw new Error('预设助手不存在');

    // E12: Re-check active authorization right before starting queued/confirmed action!
    if (this.closed || inst.status === 'disabled' || inst.status === 'paused' || !inst.config.enabled) {
      this.db.sqlite.prepare("UPDATE v2_preset_actions SET status='failed', error='助手已停用或撤权，动作已中止', updated_at=? WHERE id=?")
        .run(new Date().toISOString(), actionId);
      this.notifyChanged(inst);
      throw Object.assign(new Error('助手已停用或撤权，已中止外部动作'), { statusCode: 409 });
    }
    if (row.capability_status === 'unsupported' || row.capability_status === 'readonly') {
      throw Object.assign(new Error(row.disabled_reason || '当前连接器不支持此写操作'), { statusCode: 400 });
    }
    if (row.status === 'succeeded') {
      return { action: this.mapAction(row), idempotent: true };
    }
    if (row.status === 'running') {
      return { action: this.mapAction(row), inFlight: true };
    }

    const cardRow = this.db.sqlite.prepare('SELECT * FROM v2_preset_cards WHERE id=?').get(row.card_id) as Record<string, any>;
    const ctx: PresetActionContext = {
      instance: inst,
      actionId,
      card: {
        id: cardRow.id, connectorId: cardRow.connector_id, externalObjectId: cardRow.external_object_id,
        ruleKey: cardRow.rule_key, evidenceVersion: cardRow.evidence_version, details: parseJson(cardRow.details_json, {})
      },
      actionType: row.action_type,
      payload: parseJson(row.payload_json, {}),
      beforeState: parseJson(row.before_state_json, {}),
      duolabase: this.connectorPort('duolabase_full'),
      db: this.db,
      canContinue: () => {
        const fresh = this.getInstance(instanceId);
        return !this.closed && Boolean(fresh && fresh.status !== 'disabled' && fresh.status !== 'paused' && fresh.config.enabled);
      }
    };

    // Contract 5 / E5: If previous attempt ended 'unknown', ALWAYS readBack external truth before re-executing!
    if (row.status === 'unknown') {
      if (plugin.readBackAction) {
        try {
          const verified = await plugin.readBackAction(ctx);
          if (verified.state === 'applied') {
            this.db.sqlite.prepare("UPDATE v2_preset_actions SET status='succeeded', receipt_json=?, error=NULL, updated_at=? WHERE id=?")
              .run(JSON.stringify(scrub(verified.receipt)), new Date().toISOString(), actionId);
            this.db.sqlite.prepare("UPDATE v2_preset_cards SET state='resolved', updated_at=? WHERE id=?").run(new Date().toISOString(), row.card_id);
            this.notifyChanged(inst);
            return { action: this.getAction(actionId), verifiedUnknown: true };
          }
          if (verified.state === 'still_unknown') {
            this.db.sqlite.prepare("UPDATE v2_preset_actions SET error=?, updated_at=? WHERE id=?")
              .run(verified.error, new Date().toISOString(), actionId);
            this.notifyChanged(inst);
            return { action: this.getAction(actionId), stillUnknown: true };
          }
        } catch (err) {
          const msg = redactSecrets((err as Error).message || '回读核对失败');
          this.db.sqlite.prepare("UPDATE v2_preset_actions SET status='unknown', error=?, updated_at=? WHERE id=?")
            .run(msg, new Date().toISOString(), actionId);
          this.notifyChanged(inst);
          return { action: this.getAction(actionId), stillUnknown: true };
        }
      } else {
        return { action: this.mapAction(row), stillUnknown: true };
      }
    }

    // Mark running immediately (Contract 6 / U3: never falsely dismiss card while in flight)
    this.db.sqlite.prepare("UPDATE v2_preset_actions SET status='running', idempotency_key=COALESCE(idempotency_key,?), error=NULL, updated_at=? WHERE id=?")
      .run(idempotencyKey ?? 'pact_' + randomUUID(), new Date().toISOString(), actionId);
    this.notifyChanged(inst);

    try {
      const outcome = await plugin.executeAction(ctx);
      const now = new Date().toISOString();
      if (outcome.status === 'succeeded') {
        this.db.sqlite.prepare("UPDATE v2_preset_actions SET status='succeeded', before_state_json=COALESCE(?, before_state_json), receipt_json=?, error=NULL, updated_at=? WHERE id=?")
          .run(outcome.beforeState ? JSON.stringify(scrub(outcome.beforeState)) : null, JSON.stringify(scrub(outcome.receipt)), now, actionId);
        if (outcome.resolveCard !== false) {
          this.db.sqlite.prepare("UPDATE v2_preset_cards SET state='resolved', updated_at=? WHERE id=?").run(now, row.card_id);
        }
      } else if (outcome.status === 'conflict') {
        this.db.sqlite.prepare("UPDATE v2_preset_actions SET status='conflict', receipt_json=?, error=?, updated_at=? WHERE id=?")
          .run(outcome.receipt ? JSON.stringify(scrub(outcome.receipt)) : null, outcome.error, now, actionId);
        this.db.sqlite.prepare("UPDATE v2_preset_cards SET state='conflict', updated_at=? WHERE id=?").run(now, row.card_id);
      } else if (outcome.status === 'unknown') {
        this.db.sqlite.prepare("UPDATE v2_preset_actions SET status='unknown', receipt_json=?, error=?, updated_at=? WHERE id=?")
          .run(outcome.receipt ? JSON.stringify(scrub(outcome.receipt)) : null, outcome.error, now, actionId);
      } else {
        this.db.sqlite.prepare("UPDATE v2_preset_actions SET status='failed', error=?, updated_at=? WHERE id=?")
          .run(outcome.error, now, actionId);
      }
      this.notifyChanged(inst);
      return { action: this.getAction(actionId) };
    } catch (err) {
      const msg = redactSecrets((err as Error).message || '执行超时或失败');
      const isTimeout = /timeout|abort|timed_out|超时|network|ECONN/i.test(msg);
      this.db.sqlite.prepare('UPDATE v2_preset_actions SET status=?, error=?, updated_at=? WHERE id=?')
        .run(isTimeout ? 'unknown' : 'failed', msg, new Date().toISOString(), actionId);
      this.notifyChanged(inst);
      return { action: this.getAction(actionId) };
    }
  }

  public async rollbackAction(instanceId: string, actionId: string) {
    const row = this.db.sqlite.prepare('SELECT * FROM v2_preset_actions WHERE id=? AND instance_id=?').get(actionId, instanceId) as Record<string, any> | undefined;
    if (!row) throw Object.assign(new Error('动作不存在'), { statusCode: 404 });
    if (!row.reversible || row.status !== 'succeeded' || row.rolled_back) {
      throw Object.assign(new Error('该动作不可回滚或已恢复'), { statusCode: 400 });
    }
    const inst = this.getInstance(instanceId);
    const plugin = inst && this.plugins.get(inst.presetId);
    if (!inst || !plugin?.rollbackAction) throw new Error('该插件不支持回滚');
    const cardRow = this.db.sqlite.prepare('SELECT * FROM v2_preset_cards WHERE id=?').get(row.card_id) as Record<string, any>;
    const receipt = parseJson<Record<string, unknown>>(row.receipt_json, {});
    const res = await plugin.rollbackAction({
      instance: inst, actionId,
      card: {
        id: cardRow.id, connectorId: cardRow.connector_id, externalObjectId: cardRow.external_object_id,
        ruleKey: cardRow.rule_key, evidenceVersion: cardRow.evidence_version, details: parseJson(cardRow.details_json, {})
      },
      actionType: row.action_type,
      payload: parseJson(row.payload_json, {}),
      beforeState: parseJson(row.before_state_json, {}),
      duolabase: this.connectorPort('duolabase_full'),
      db: this.db,
      canContinue: () => !this.closed,
      receipt
    });
    if (!res.ok) throw Object.assign(new Error(res.error || '恢复失败'), { statusCode: 409 });
    const now = new Date().toISOString();
    this.db.sqlite.prepare('UPDATE v2_preset_actions SET rolled_back=1, receipt_json=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(scrub({ ...receipt, rollback: res.receipt ?? { ok: true } })), now, actionId);
    this.db.sqlite.prepare("UPDATE v2_preset_cards SET state='open', updated_at=? WHERE id=?").run(now, row.card_id);
    this.notifyChanged(inst);
    return { action: this.getAction(actionId) };
  }

  public getQuotedRefSnapshot(kind: 'preset_card' | 'preset_module', refId: string) {
    if (kind === 'preset_card') {
      const row = this.db.sqlite.prepare('SELECT * FROM v2_preset_cards WHERE id=?').get(refId) as Record<string, any> | undefined;
      if (!row) return null;
      return {
        kind, id: row.id, presetVersion: row.preset_version, title: row.title,
        summary: row.summary, sourceLabel: row.source_label, evidenceLevel: row.evidence_level,
        details: parseJson(row.details_json, {}), state: row.state, replayableAuthorization: false
      };
    }
    const [instanceId, moduleKind] = refId.split(':');
    const cards = this.loadCards(instanceId).filter(c => c.moduleKind === moduleKind);
    const inst = this.getInstance(instanceId);
    return inst ? {
      kind, id: refId, instanceTitle: inst.title, moduleKind,
      count: cards.length, cards: cards.slice(0, 20), replayableAuthorization: false
    } : null;
  }

  private connectorPort(defaultPolicy: ToolPolicy, services?: string[]): PresetDuolaBasePort {
    const issueReadOrWrite = (policy: ToolPolicy) => this.sandbox.issueScopedToken({
      principalKind: 'thread_owner', memberId: 'preset_mate', attemptId: 'preset_' + randomUUID().slice(0, 8),
      threadId: 'preset_maintenance', toolPolicy: policy
    });
    return {
      listConnectors: async () => {
        const claims = issueReadOrWrite('duolabase_readonly');
        this.sandbox.assertExternalToolAllowed(claims, 'connector_list', {});
        const raw = await this.duolabase.callTool('connector_list', {});
        const rows = normalizeConnectorRows(raw).filter(row => !services?.length || services.includes(row.service));
        const out: PresetConnectorMeta[] = [];
        for (const r of rows) {
          if (r.status !== 'active') {
            out.push({ ...r, tools: new Set() });
            continue;
          }
          try {
            const tools = await this.discoverTools(r.id);
            out.push({ ...r, tools });
          } catch (err) {
            out.push({ ...r, tools: new Set(), error: redactSecrets((err as Error).message) });
          }
        }
        return out;
      },
      discoverConnectorTools: (cid) => this.discoverTools(cid),
      callConnector: async (connectorId, toolName, args, policy) => {
        const claims = issueReadOrWrite(policy ?? defaultPolicy);
        this.sandbox.assertExternalToolAllowed(claims, 'connector_call', { connectorId, toolName });
        return unwrapConnectorResult(await this.duolabase.callTool('connector_call', { connectorId, toolName, arguments: args }));
      }
    };
  }

  private async discoverTools(connectorId: string): Promise<Set<string>> {
    const claims = this.sandbox.issueScopedToken({
      principalKind: 'thread_owner', memberId: 'preset_mate', attemptId: 'preset_disc',
      threadId: 'preset_maintenance', toolPolicy: 'duolabase_readonly'
    });
    this.sandbox.assertExternalToolAllowed(claims, 'connector_discover', { connectorId });
    const raw = await this.duolabase.callTool('connector_discover', { connectorId });
    return normalizeDiscoveredTools(raw);
  }

  private projectRootFor(instance: PresetMateInstanceRecord): string | null {
    if (instance.scope !== 'project' || !instance.projectId) return null;
    return getProject(this.db, instance.projectId)?.workspaceRoot ?? null;
  }

  private ensureAssistantThread(manifest: PresetMateManifest, projectId: string, title: string): string {
    const readyMember = this.db.listMembers().find(m => m.status === 'ready') ?? this.db.listMembers()[0];
    const projectRoot = projectId !== PERSONAL_GLOBAL_PROJECT_ID ? getProject(this.db, projectId)?.workspaceRoot ?? undefined : undefined;
    const thread = this.threads.createThread({
      title,
      projectId,
      activeOwnerMemberId: readyMember?.id ?? 'member_default',
      workspacePath: projectRoot,
      permissionMode: 'approval_required'
    });
    return thread.id;
  }

  private persistCandidates(instanceId: string, presetVersion: string, runSeq: number, candidates: PresetScanCandidate[]): number {
    if (!candidates.length) return 0; // E9: Empty check writes 0 messages and 0 noise!
    const now = new Date().toISOString();
    let count = 0;
    this.db.inTransaction(() => {
      for (const cand of candidates) {
        const dedupeKey = createHash('sha256').update(JSON.stringify([
          instanceId, cand.connectorId, cand.externalObjectId, cand.ruleKey, cand.evidenceVersion
        ])).digest('hex');
        const cardId = 'pcard_' + randomUUID().slice(0, 12);
        const existing = this.db.sqlite.prepare('SELECT id, state FROM v2_preset_cards WHERE instance_id=? AND dedupe_key=?')
          .get(instanceId, dedupeKey) as { id: string; state: string } | undefined;
        const cleanSummary = redactSecrets(cand.summary);
        const cleanDetails = scrub(cand.details);
        let activeCardId = cardId;
        if (existing) {
          activeCardId = existing.id;
          // Preserve user ignored / resolved / conflict decisions across scans unless evidence version changes!
          this.db.sqlite.prepare(`
            UPDATE v2_preset_cards SET severity=?, evidence_level=?, title=?, summary=?, source_label=?,
              details_json=?, last_run_seq=?, updated_at=? WHERE id=?
          `).run(cand.severity, cand.evidenceLevel, redactSecrets(cand.title), cleanSummary,
            cand.sourceLabel, JSON.stringify(cleanDetails), runSeq, now, existing.id);
        } else {
          this.db.sqlite.prepare(`
            INSERT INTO v2_preset_cards (
              id, instance_id, preset_version, dedupe_key, connector_id, external_object_id, rule_key,
              evidence_version, module_kind, severity, evidence_level, title, summary, source_label,
              details_json, state, last_run_seq, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
          `).run(cardId, instanceId, presetVersion, dedupeKey, cand.connectorId, cand.externalObjectId,
            cand.ruleKey, cand.evidenceVersion, cand.moduleKind, cand.severity, cand.evidenceLevel,
            redactSecrets(cand.title), cleanSummary, cand.sourceLabel, JSON.stringify(cleanDetails),
            runSeq, now, now);
          count++;
        }

        if (Array.isArray(cand.actions)) {
          const existingActions = this.db.sqlite.prepare('SELECT action_type FROM v2_preset_actions WHERE card_id=?')
            .all(activeCardId) as Array<{ action_type: string }>;
          for (const act of cand.actions) {
            if (existingActions.some(a => a.action_type === act.actionType)) continue;
            this.db.sqlite.prepare(`
              INSERT INTO v2_preset_actions (
                id, card_id, instance_id, action_type, label, status, reversible, rolled_back,
                atomic_conditional, capability_status, disabled_reason, target_summary, payload_json, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?, ?, ?, ?)
            `).run('pact_' + randomUUID().slice(0, 12), activeCardId, instanceId, act.actionType, act.label,
              act.reversible ? 1 : 0, act.atomicConditional ? 1 : 0, act.capabilityStatus, act.disabledReason ?? null,
              redactSecrets(act.targetSummary), JSON.stringify(scrub(act.payload)), now, now);
          }
        }
      }
    });
    return count;
  }

  private loadCards(instanceId: string): PresetMateCardRecord[] {
    const cardRows = this.db.sqlite.prepare("SELECT * FROM v2_preset_cards WHERE instance_id=? ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, updated_at DESC LIMIT 200")
      .all(instanceId) as Array<Record<string, any>>;
    const actionRows = this.db.sqlite.prepare('SELECT * FROM v2_preset_actions WHERE instance_id=? ORDER BY created_at')
      .all(instanceId) as Array<Record<string, any>>;
    const actionsByCard = new Map<string, ReturnType<PresetMateEngine['mapAction']>[]>();
    for (const r of actionRows) {
      const list = actionsByCard.get(r.card_id) ?? [];
      list.push(this.mapAction(r));
      actionsByCard.set(r.card_id, list);
    }
    return cardRows.map(r => ({
      id: r.id, instanceId: r.instance_id, presetVersion: r.preset_version,
      connectorId: r.connector_id, externalObjectId: r.external_object_id,
      ruleKey: r.rule_key, evidenceVersion: r.evidence_version, moduleKind: r.module_kind,
      severity: r.severity, evidenceLevel: r.evidence_level, title: r.title,
      summary: r.summary, sourceLabel: r.source_label, details: parseJson(r.details_json, {}),
      state: r.state, createdAt: r.created_at, updatedAt: r.updated_at,
      actions: actionsByCard.get(r.id) ?? []
    }));
  }

  private getAction(id: string) {
    const row = this.db.sqlite.prepare('SELECT * FROM v2_preset_actions WHERE id=?').get(id) as Record<string, any>;
    return this.mapAction(row);
  }

  private mapAction(r: Record<string, any>) {
    return {
      id: r.id, cardId: r.card_id, instanceId: r.instance_id, actionType: r.action_type,
      label: r.label, status: r.status, reversible: Boolean(r.reversible), rolledBack: Boolean(r.rolled_back),
      atomicConditional: Boolean(r.atomic_conditional), capabilityStatus: r.capability_status,
      disabledReason: r.disabled_reason ?? undefined, targetSummary: r.target_summary,
      payload: parseJson(r.payload_json, {}), receipt: r.receipt_json ? parseJson(r.receipt_json, null) : null,
      error: r.error ?? null, updatedAt: r.updated_at
    };
  }

  private mapInstance(r: Record<string, any>): PresetMateInstanceRecord {
    const counts = this.db.sqlite.prepare(`
      SELECT
        COUNT(DISTINCT CASE WHEN c.module_kind='action_list' AND c.state IN ('open','conflict') THEN c.id END) AS pendingCount,
        SUM(CASE WHEN a.status='unknown' THEN 1 ELSE 0 END) AS unknownCount
      FROM v2_preset_cards c
      LEFT JOIN v2_preset_actions a ON a.card_id=c.id
      WHERE c.instance_id=?
    `).get(r.id) as { pendingCount?: number; unknownCount?: number } | undefined;
    return {
      id: r.id, presetId: r.preset_id, title: r.title, scope: r.scope, projectId: r.project_id ?? null,
      threadId: r.thread_id ?? null, status: r.status, config: defaultConfig(parseJson(r.config_json, {})),
      lastRunAt: r.last_run_at ?? null, lastSuccessAt: r.last_success_at ?? null, lastError: r.last_error ?? null,
      coverageSummary: r.coverage_summary ?? '',
      pendingCount: Number(counts?.pendingCount ?? 0),
      unknownCount: Number(counts?.unknownCount ?? 0),
      createdAt: r.created_at, updatedAt: r.updated_at
    };
  }

  private syncDashboardSnapshot(instanceId: string): PresetMateDashboardView {
    const cards = this.loadCards(instanceId);
    const inst = this.getInstance(instanceId)!;
    const plugin = this.plugins.get(inst.presetId)!;
    const actionCards = cards.filter(c => c.moduleKind === 'action_list' && c.state !== 'ignored' && c.state !== 'archived');
    const digestCards = cards.filter(c => c.moduleKind === 'digest_list' && c.state !== 'ignored' && c.state !== 'archived');
    return {
      instance: inst, manifest: plugin.manifest,
      metrics: [
        { key: 'total', label: '发现总数', value: actionCards.length + digestCards.length },
        { key: 'open', label: '待确认', value: actionCards.filter(c => c.state === 'open' || c.state === 'conflict').length, tone: 'warn' }
      ],
      actionCards, digestCards, digestDefaultVisible: 5, digestTotalCount: digestCards.length,
      capabilities: [], gaps: [], autoRules: this.listAutoRules(instanceId), pendingCandidatesCount: 0, labels: PRESET_UI_LABELS
    };
  }

  private maybeNotifyHighPriority(inst: PresetMateInstanceRecord, candidates: PresetScanCandidate[], gaps: PresetGapNotice[]) {
    if (!this.notifications || !inst.threadId) return;
    const hasHigh = candidates.some(c => c.severity === 'high');
    const hasAuth = gaps.some(g => g.kind === 'auth_required');
    if (hasHigh || hasAuth) {
      this.notifications.handleEvent({
        type: 'task.run_delivered',
        threadId: inst.threadId,
        taskId: inst.id,
        runId: `preset_${inst.id}_${Date.now()}`
      } as any, () => true);
    }
  }

  private notifyChanged(instance: PresetMateInstanceRecord) {
    this.onChanged?.(instance);
  }
}
