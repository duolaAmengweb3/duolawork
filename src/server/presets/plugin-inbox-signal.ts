import type { PresetEvidenceLevel, PresetGapNotice } from '../../shared/types.js';
import { buildConnectorCapabilityMatrix, classifyConnectorError } from './capabilities.js';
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

const SECURITY_OR_FAIL_RE = /(security alert|unusual sign|password reset|payment failed|overdue|suspended|异常登录|安全告警|安全警告|扣款失败|已逾期|账号冻结|停服通知)/i;
const SUB_OR_BILL_RE = /(subscription|renewal|auto.?renew|billing|invoice|receipt|membership|续费|订阅|账单|会员|发票|收据|自动扣费|trial ending)/i;
const RECURRING_PROOF_RE = /(renews?\s+on|next\s+billing|auto.?renew|monthly\s+plan|annual\s+plan|every\s+month|every\s+year|billed\s+monthly|billed\s+annually|每月|每年|自动续费|下期扣款|续期日|连续包[月年])/i;
const SINGLE_RECEIPT_RE = /(receipt|invoice|order\s+confirm|付款成功|订单支付|发票|收据)/i;
const IMPORTANT_HUMAN_RE = /(urgent|deadline|action required|please reply|interview|contract|approval|请查收|请回复|审批|截止|合同|紧急|待确认)/i;
const NO_REPLY_RE = /(no-?reply|donotreply|newsletter|marketing|promo|digest@|notifications?@)/i;

function selectConnectors(ctx: PresetScanContext): PresetConnectorMeta[] {
  const ids = new Set(ctx.instance.config.connectorIds);
  return ids.size > 0
    ? ctx.connectors.filter(c => ids.has(c.id))
    : ctx.connectors.filter(c => c.status === 'active');
}

function unwrapMcp(raw: any): any {
  if (!raw) return raw;
  if (Array.isArray(raw.content)) {
    for (const part of raw.content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        try { return JSON.parse(part.text); } catch { /* Plain text. */ }
      }
    }
  }
  return raw;
}

function headerValue(msg: any, key: string): string {
  const headers = msg?.payload?.headers;
  if (Array.isArray(headers)) {
    const found = headers.find((h: any) => String(h?.name || '').toLowerCase() === key.toLowerCase());
    if (found?.value) return String(found.value);
  }
  return String(msg?.[key] || msg?.[key.toLowerCase()] || '');
}

function extractAmount(text: string): string | null {
  const m = text.match(/(?:\$|USD\s*|￥|CNY\s*|RMB\s*|€|£)\s*\d+(?:[.,]\d{1,2})?/i);
  return m ? m[0].trim() : null;
}

function isTimeoutError(err: unknown): boolean {
  return /timeout|timed.?out|abort|ECONN|ETIMEDOUT|network|超时/i.test(String((err as Error)?.message ?? err ?? ''));
}

interface ParsedMail {
  id: string;
  folder?: string;
  subject: string;
  from: string;
  date: string;
  bodyText: string;
  flags: string[];
}

function parseGmailMessage(id: string, raw: any): ParsedMail {
  const obj = unwrapMcp(raw) || {};
  return {
    id: String(obj.id || id),
    subject: headerValue(obj, 'Subject') || '(无主题邮件)',
    from: headerValue(obj, 'From') || '未知发件人',
    date: headerValue(obj, 'Date') || '',
    bodyText: [headerValue(obj, 'Subject'), obj.snippet, obj.text, obj.body].filter(Boolean).join('\n'),
    flags: Array.isArray(obj.labelIds) ? obj.labelIds.map(String) : []
  };
}

function parse163Message(item: any, detailRaw: any): ParsedMail {
  const detail = unwrapMcp(detailRaw) || {};
  const merged = { ...item, ...detail };
  return {
    id: String(merged.uid ?? merged.id ?? merged.messageId ?? ''),
    folder: String(merged.folder || 'INBOX'),
    subject: String(merged.subject || '(无主题邮件)'),
    from: String(merged.from || merged.sender || '未知发件人'),
    date: String(merged.date || merged.receivedAt || ''),
    bodyText: [merged.subject, merged.snippet, merged.text, merged.body].filter(Boolean).join('\n'),
    flags: Array.isArray(merged.flags) ? merged.flags.map(String) : []
  };
}

function classifyEmail(
  conn: PresetConnectorMeta,
  mail: ParsedMail,
  canMark163: boolean
): PresetScanCandidate | null {
  const full = `${mail.subject}\n${mail.bodyText}`;
  const isSecurity = SECURITY_OR_FAIL_RE.test(full);
  const isSub = SUB_OR_BILL_RE.test(full);
  const isImportant = IMPORTANT_HUMAN_RE.test(full) || (isSecurity && !NO_REPLY_RE.test(mail.from));

  if (!isSecurity && !isSub && !isImportant) return null;

  const isGmail = conn.service === 'google-gmail';
  const amount = extractAmount(full);
  const markActions = !isGmail && canMark163 ? [
    {
      actionType: 'mark_seen',
      label: '标记已读',
      reversible: true,
      atomicConditional: false,
      capabilityStatus: 'available' as const,
      targetSummary: `${mail.subject} (${conn.name})`,
      payload: { connectorId: conn.id, messageId: mail.id, folder: mail.folder || 'INBOX', flag: 'Seen', value: true }
    },
    {
      actionType: 'mark_flagged',
      label: '加星标跟进',
      reversible: true,
      atomicConditional: false,
      capabilityStatus: 'available' as const,
      targetSummary: `${mail.subject} (${conn.name})`,
      payload: { connectorId: conn.id, messageId: mail.id, folder: mail.folder || 'INBOX', flag: 'Flagged', value: true }
    }
  ] : undefined; // Gmail stays strictly read-only without write buttons!

  if (isSub && !isSecurity) {
    let evidenceLevel: PresetEvidenceLevel = 'unknown';
    let evidenceNote = '未识别到明确周期或金额，请结合原邮件核实是否仍在订阅。';
    if (RECURRING_PROOF_RE.test(full)) {
      evidenceLevel = 'confirmed';
      evidenceNote = `识别到周期性续费声明${amount ? `（金额：${amount}）` : ''}。`;
    } else if (SINGLE_RECEIPT_RE.test(full) || amount) {
      evidenceLevel = 'inferred';
      evidenceNote = `仅见单次账单/收据${amount ? `（${amount}）` : ''}，未确认连续扣费，不自动判定为僵尸订阅。`;
    }
    return {
      connectorId: conn.id,
      externalObjectId: mail.id,
      ruleKey: 'inbox_subscription',
      evidenceVersion: `${mail.date}:${evidenceLevel}`,
      moduleKind: 'action_list',
      severity: evidenceLevel === 'confirmed' ? 'medium' : 'low',
      evidenceLevel,
      title: `订阅与账单线索：${mail.subject}`,
      summary: `来自 ${mail.from} · ${evidenceNote}${isGmail ? '（Gmail 只读，仅出摘要与跟踪）' : ''}`,
      sourceLabel: conn.name,
      details: { connectorId: conn.id, service: conn.service, from: mail.from, date: mail.date, amount, evidenceNote },
      actions: markActions
    };
  }

  return {
    connectorId: conn.id,
    externalObjectId: mail.id,
    ruleKey: isSecurity ? 'inbox_security_alert' : 'inbox_important',
    evidenceVersion: `${mail.date}:${mail.flags.join(',')}`,
    moduleKind: isSecurity && !isGmail && canMark163 ? 'action_list' : 'digest_list',
    severity: isSecurity ? 'high' : 'medium',
    evidenceLevel: isSecurity ? 'confirmed' : 'inferred',
    title: `${isSecurity ? '高优告警' : '重要邮件'}：${mail.subject}`,
    summary: `发件人 ${mail.from}${mail.date ? ` · ${mail.date}` : ''}${amount ? ` · 涉及金额 ${amount}` : ''}`,
    sourceLabel: conn.name,
    details: { connectorId: conn.id, service: conn.service, from: mail.from, date: mail.date, amount },
    actions: isSecurity && !isGmail && canMark163 ? markActions : undefined
  };
}

export const inboxSignalPlugin: PresetMatePlugin = {
  manifest: {
    id: 'inbox-signal',
    version: '1.0.0',
    title: '收件箱与订阅信号',
    titleEn: 'Inbox & Billing Signal',
    description: '多账号追踪 Gmail / 163 重要邮件、安全告警与订阅扣费信号；严格区分只读账号与可标记账号，不误判单次收据为僵尸订阅。',
    scope: 'personal_global',
    defaultModuleTitles: {
      metrics: '账号与信号概览',
      actionList: '订阅核对与可逆标记',
      digestList: '重要通知与高优摘要'
    },
    supportedServices: ['google-gmail', 'netease-163-mail', 'feishu', 'duolawork-feishu'],
    supportsLocalDirectories: false
  },

  probeCapabilities({ config, connectors, projectRoot }) {
    return buildConnectorCapabilityMatrix({ presetId: 'inbox-signal', config, connectors, projectRoot });
  },

  async scanStageA(ctx: PresetScanContext): Promise<PresetScanOutput> {
    const candidates: PresetScanCandidate[] = [];
    const gaps: PresetGapNotice[] = [];
    const covered: string[] = [];
    const selected = selectConnectors(ctx);
    const maxTotal = Math.max(1, ctx.budget.maxItems);
    const lookbackDays = ctx.instance.config.lookbackDays || 90;

    const pushWithOverflow = (list: PresetScanCandidate[], overflow: PresetScanCandidate[]) => {
      for (const item of list) {
        if (candidates.length < maxTotal) candidates.push(item);
        else overflow.push(item);
      }
    };

    for (const conn of selected) {
      if (!ctx.canStillRun() || ctx.overBudget()) {
        gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'incomplete_cursor', summary: `${conn.name} 受预算上限暂缓，下轮继续` });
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
          summary: `${conn.name} 尚无会话历史消息列表工具，暂不可自动巡检群聊/私信待办（已标记待补齐）`
        });
        continue;
      }

      if (conn.service === 'google-gmail') {
        if (!conn.tools.has('gmail_list_messages') || !conn.tools.has('gmail_get_message')) {
          gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported', summary: `${conn.name} 缺少 Gmail 读取工具` });
          continue;
        }
        const sourceKey = `gmail:${conn.id}`;
        const cur = ctx.getCursor(sourceKey);
        const overflow: PresetScanCandidate[] = [];
        const hadPending = cur.pendingCandidates.length > 0;
        if (hadPending) pushWithOverflow(cur.pendingCandidates, overflow);

        let pageToken = cur.cursorValue === 'done' ? '' : cur.cursorValue;
        let fetchedCount = 0;
        let hasMore = Boolean(pageToken);
        const shouldSkipFetch = (hadPending && cur.cursorValue === 'done') || candidates.length >= maxTotal;
        try {
          while (!shouldSkipFetch && ctx.canStillRun() && !ctx.overBudget()) {
            const listRaw = unwrapMcp(await ctx.duolabase.callConnector(conn.id, 'gmail_list_messages', {
              q: `newer_than:${lookbackDays}d`,
              maxResults: Math.min(20, maxTotal),
              ...(pageToken ? { pageToken } : {})
            }, 'duolabase_readonly'));
            const msgs: Array<{ id: string }> = Array.isArray(listRaw?.messages) ? listRaw.messages
              : Array.isArray(listRaw?.items) ? listRaw.items : [];
            const nextTok = listRaw?.nextPageToken ? String(listRaw.nextPageToken) : '';
            const perItemCands: PresetScanCandidate[] = [];
            for (const m of msgs) {
              if (!m?.id) continue;
              if (!ctx.canStillRun() || ctx.overBudget()) { hasMore = true; break; }
              const rawMsg = await ctx.duolabase.callConnector(conn.id, 'gmail_get_message', { id: String(m.id) }, 'duolabase_readonly');
              fetchedCount++;
              const parsed = parseGmailMessage(String(m.id), rawMsg);
              const cand = classifyEmail(conn, parsed, false);
              if (cand) perItemCands.push(cand);
            }
            pushWithOverflow(perItemCands, overflow);
            pageToken = nextTok;
            hasMore = Boolean(pageToken);
            if (!nextTok || candidates.length >= maxTotal || !ctx.canStillRun() || ctx.overBudget()) break;
          }
          ctx.saveCursor({
            sourceKey,
            cursorValue: hasMore ? pageToken : 'done',
            pendingCandidates: overflow,
            coverage: { lookbackDays, fetchedCount, hasMore, remaining: overflow.length }
          });
          gaps.push({
            sourceId: conn.id, sourceLabel: conn.name, kind: 'read_only',
            summary: `${conn.name} 为只读账号，仅生成摘要与订阅识别；共检视 ${fetchedCount} 封${overflow.length ? `（尚余 ${overflow.length} 条待续扫）` : ''}`
          });
          covered.push(`${conn.name}(${fetchedCount}封)`);
        } catch (err) {
          gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: classifyConnectorError(err), summary: `${conn.name} 扫描失败：${(err as Error).message}` });
        }
      } else if (conn.service === 'netease-163-mail') {
        if (!conn.tools.has('list_messages') || !conn.tools.has('read_message')) {
          gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported', summary: `${conn.name} 缺少 163 列表或读取工具` });
          continue;
        }
        const canMark = conn.tools.has('mark_message');
        const sourceKey = `mail163:${conn.id}`;
        const cur = ctx.getCursor(sourceKey);
        const overflow: PresetScanCandidate[] = [];
        const hadPending = cur.pendingCandidates.length > 0;
        if (hadPending) pushWithOverflow(cur.pendingCandidates, overflow);

        let offset = cur.cursorValue && cur.cursorValue !== 'done' ? Math.max(0, Number(cur.cursorValue) || 0) : 0;
        let fetchedCount = 0;
        let hasMore = Boolean(cur.cursorValue && cur.cursorValue !== 'done');
        const shouldSkipFetch = (hadPending && cur.cursorValue === 'done') || candidates.length >= maxTotal;
        const pageSize = Math.min(20, maxTotal);
        try {
          while (!shouldSkipFetch && ctx.canStillRun() && !ctx.overBudget()) {
            // Strictly use list_messages pagination — never search_messages (200-envelope truncation risk)!
            const listRaw = unwrapMcp(await ctx.duolabase.callConnector(conn.id, 'list_messages', {
              folder: 'INBOX', offset, limit: pageSize
            }, 'duolabase_readonly'));
            const rows: any[] = Array.isArray(listRaw?.messages) ? listRaw.messages
              : Array.isArray(listRaw?.items) ? listRaw.items : [];
            if (!rows.length) { hasMore = false; offset = 0; break; }
            const batchCands: PresetScanCandidate[] = [];
            for (const row of rows) {
              if (!ctx.canStillRun() || ctx.overBudget()) { hasMore = true; break; }
              const uid = String(row.uid ?? row.id ?? row.messageId ?? '');
              if (!uid) continue;
              const detail = await ctx.duolabase.callConnector(conn.id, 'read_message', { folder: row.folder || 'INBOX', uid }, 'duolabase_readonly');
              fetchedCount++;
              const parsed = parse163Message(row, detail);
              const cand = classifyEmail(conn, parsed, canMark);
              if (cand) batchCands.push(cand);
            }
            pushWithOverflow(batchCands, overflow);
            offset += rows.length;
            const total = Number(listRaw?.total ?? 0);
            hasMore = Boolean(listRaw?.hasMore) || (total > 0 ? offset < total : rows.length === pageSize);
            if (!hasMore || candidates.length >= maxTotal || !ctx.canStillRun() || ctx.overBudget()) break;
          }
          ctx.saveCursor({
            sourceKey,
            cursorValue: hasMore ? String(offset) : 'done',
            pendingCandidates: overflow,
            coverage: { lookbackDays, fetchedCount, offset, hasMore, remaining: overflow.length }
          });
          if (hasMore || overflow.length > 0) {
            gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'incomplete_cursor', summary: `${conn.name} 本轮检视 ${fetchedCount} 封，游标停于 offset=${offset} 待下轮续扫` });
          } else {
            gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported', summary: `${conn.name} 当前仅支持标记已读/星标，不支持移动归档文件夹` });
          }
          covered.push(`${conn.name}(${fetchedCount}封)`);
        } catch (err) {
          gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: classifyConnectorError(err), summary: `${conn.name} 扫描失败：${(err as Error).message}` });
        }
      }
    }

    return {
      candidates,
      gaps,
      coverageSummary: covered.length ? `已覆盖 ${lookbackDays} 天窗：${covered.join(' · ')}` : '暂无活跃邮箱/消息数据源',
      stageAStats: { candidateCount: candidates.length, gapCount: gaps.length }
    };
  },

  async executeAction(ctx: PresetActionContext): Promise<PresetExecOutcome> {
    if (!ctx.canContinue()) return { status: 'failed', error: '助手已停用或撤权' };
    if (ctx.actionType !== 'mark_seen' && ctx.actionType !== 'mark_flagged') {
      return { status: 'failed', error: `不支持的动作类型: ${ctx.actionType}` };
    }
    const connectorId = String(ctx.payload.connectorId || ctx.card.connectorId);
    const messageId = String(ctx.payload.messageId || ctx.card.externalObjectId);
    const folder = String(ctx.payload.folder || 'INBOX');
    const flag = ctx.actionType === 'mark_seen' ? 'Seen' : 'Flagged';

    let beforeFlags: string[] = [];
    try {
      const msg = unwrapMcp(await ctx.duolabase.callConnector(connectorId, 'read_message', { folder, uid: messageId }, 'duolabase_readonly'));
      beforeFlags = Array.isArray(msg?.flags) ? msg.flags.map(String) : [];
    } catch { /* Proceed cleanly if before-read unavailable. */ }

    if (!ctx.canContinue()) return { status: 'failed', error: '助手已停用或撤权' };
    try {
      const remote = await ctx.duolabase.callConnector(connectorId, 'mark_message', {
        folder, uid: messageId, flag, value: true
      }, 'duolabase_full');
      return {
        status: 'succeeded',
        beforeState: { connectorId, folder, messageId, flag, hadFlag: beforeFlags.includes(flag) },
        receipt: { connectorId, folder, messageId, flag, value: true, remote }
      };
    } catch (err) {
      if (isTimeoutError(err)) {
        return { status: 'unknown', error: `标记操作超时结果未知，需先回读核对：${(err as Error).message}` };
      }
      return { status: 'failed', error: (err as Error).message || '邮件标记失败' };
    }
  },

  async readBackAction(ctx: PresetActionContext): Promise<PresetReadBackOutcome> {
    const connectorId = String(ctx.payload.connectorId || ctx.card.connectorId);
    const messageId = String(ctx.payload.messageId || ctx.card.externalObjectId);
    const folder = String(ctx.payload.folder || 'INBOX');
    const flag = ctx.actionType === 'mark_seen' ? 'Seen' : 'Flagged';
    const msg = unwrapMcp(await ctx.duolabase.callConnector(connectorId, 'read_message', { folder, uid: messageId }, 'duolabase_readonly'));
    const flags = Array.isArray(msg?.flags) ? msg.flags.map(String) : [];
    if (flags.some((f: string) => f.toLowerCase().includes(flag.toLowerCase()))) {
      return { state: 'applied', receipt: { connectorId, folder, messageId, flag, value: true, recovered: true } };
    }
    return { state: 'not_applied', reason: `163 邮件尚未带有 ${flag} 标记` };
  },

  async rollbackAction(ctx) {
    const connectorId = String(ctx.receipt.connectorId || ctx.payload.connectorId || ctx.card.connectorId);
    const messageId = String(ctx.receipt.messageId || ctx.payload.messageId || ctx.card.externalObjectId);
    const folder = String(ctx.receipt.folder || ctx.payload.folder || 'INBOX');
    const flag = String(ctx.receipt.flag || (ctx.actionType === 'mark_seen' ? 'Seen' : 'Flagged'));
    const hadFlag = Boolean(ctx.beforeState.hadFlag);
    const res = await ctx.duolabase.callConnector(connectorId, 'mark_message', {
      folder, uid: messageId, flag, value: hadFlag
    }, 'duolabase_full');
    return { ok: true, receipt: { restored: true, flag, value: hadFlag, remote: res } };
  }
};
