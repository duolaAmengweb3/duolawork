import type { PresetEvidenceLevel, PresetGapNotice } from '../../shared/types.js';
import { buildConnectorCapabilityMatrix, classifyConnectorError } from './capabilities.js';
import { unwrapConnectorResult as unwrapMcp } from './connector-results.js';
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
  const bodyParts: string[] = [];
  const readPart = (part: any, depth = 0) => {
    if (!part || depth > 12) return;
    if (part.body?.data && (!part.mimeType || ['text/plain', 'text/html'].includes(part.mimeType))) {
      bodyParts.push(Buffer.from(String(part.body.data), 'base64url').toString('utf8').replace(/<[^>]*>/g, ' '));
    }
    for (const child of part.parts ?? []) readPart(child, depth + 1);
  };
  readPart(obj.payload);
  return {
    id: String(obj.id || id),
    subject: headerValue(obj, 'Subject') || '(无主题邮件)',
    from: headerValue(obj, 'From') || '未知发件人',
    date: headerValue(obj, 'Date') || '',
    bodyText: [headerValue(obj, 'Subject'), obj.snippet, obj.text, typeof obj.body === 'string' ? obj.body : '', ...bodyParts].filter(Boolean).join('\n'),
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
    from: typeof (merged.from || merged.sender) === 'string' ? merged.from || merged.sender
      : String(merged.from?.text || merged.from?.name || merged.from?.address || '未知发件人'),
    date: String(merged.date || merged.receivedAt || ''),
    bodyText: [merged.subject, merged.snippet, merged.text, merged.body].filter(Boolean).join('\n'),
    flags: Array.isArray(merged.flags) ? merged.flags.map(String) : [...(merged.seen ? ['Seen'] : []), ...(merged.flagged ? ['Flagged'] : [])]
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
  const date = Date.parse(mail.date);
  const dateLabel = Number.isFinite(date) ? new Date(date).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}) : '';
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
      title: mail.subject,
      summary: `${mail.from} · ${evidenceNote}`,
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
    title: mail.subject,
    summary: `${isSecurity ? '安全提醒 · ' : ''}${mail.from}${dateLabel ? ` · ${dateLabel}` : ''}${amount ? ` · ${amount}` : ''}`,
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
      actionList: '待你核对',
      digestList: '重要邮件'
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
    const chosen = selectConnectors(ctx);
    const mail = chosen.filter(c => ['google-gmail', 'netease-163-mail'].includes(c.service));
    const run = ctx.db.sqlite.prepare('SELECT run_seq FROM v2_preset_mates WHERE id=?').get(ctx.instance.id);
    const turn = Math.max(0, Number(run?.run_seq ?? 1) - 1) % Math.max(1, mail.length);
    const selected = [...mail.slice(turn), ...mail.slice(0, turn), ...chosen.filter(c => !mail.includes(c))];
    const maxTotal = Math.max(1, ctx.budget.maxItems);
    const lookbackDays = ctx.instance.config.lookbackDays || 90;
    const scanDeadline = Date.now() + ctx.budget.deadlineMs;
    const mailCount = selected.filter(c => ['google-gmail', 'netease-163-mail'].includes(c.service) && c.status === 'active' && !c.error).length;
    let remainingMailSources = mailCount;
    const perSourceCalls = Math.max(2, Math.floor(ctx.budget.maxToolCalls / Math.max(1, mailCount)));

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

      if (conn.status !== 'active') continue;
      const sourceStartedCalls = ctx.toolCallsUsed;
      const sourceDeadline = Date.now() + Math.max(1, (scanDeadline - Date.now()) / Math.max(1, remainingMailSources));
      if (['google-gmail', 'netease-163-mail'].includes(conn.service)) remainingMailSources--;
      const sourceBudgetDone = () => ctx.overBudget() || ctx.toolCallsUsed - sourceStartedCalls >= perSourceCalls ||
        Date.now() >= sourceDeadline && ctx.toolCallsUsed - sourceStartedCalls >= 2;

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
        let pendingIds: Array<{id: string}> = Array.isArray(cur.coverage.pendingMessages) ? cur.coverage.pendingMessages as Array<{id: string}> : [];
        let nextToken = typeof cur.coverage.nextPageToken === 'string' ? cur.coverage.nextPageToken : '';
        let fetchedCount = 0;
        let hasMore = Boolean(pageToken || pendingIds.length);
        const shouldSkipFetch = (hadPending && cur.cursorValue === 'done') || candidates.length >= maxTotal;
        try {
          while (!shouldSkipFetch && ctx.canStillRun() && !sourceBudgetDone()) {
            if (!pendingIds.length) {
              const listRaw = unwrapMcp(await ctx.duolabase.callConnector(conn.id, 'gmail_list_messages', {
                q: `newer_than:${lookbackDays}d`, maxResults: Math.min(20, maxTotal), ...(pageToken ? { pageToken } : {})
              }, 'duolabase_readonly'));
              if (!Array.isArray(listRaw?.messages) && !Array.isArray(listRaw?.items) && listRaw?.resultSizeEstimate !== 0) {
                throw new Error('邮箱列表返回格式暂无法识别，未将本次读取记为空邮箱');
              }
              pendingIds = (listRaw.messages ?? listRaw.items ?? []).filter((m: any) => m?.id).map((m: any) => ({id: String(m.id)}));
              nextToken = String(listRaw.nextPageToken || '');
            }
            while (pendingIds.length && ctx.canStillRun() && !sourceBudgetDone() && candidates.length < maxTotal) {
              const m = pendingIds[0];
              const rawMsg = await ctx.duolabase.callConnector(conn.id, 'gmail_get_message', { messageId: m.id, format: 'full' }, 'duolabase_readonly');
              const cand = classifyEmail(conn, parseGmailMessage(m.id, rawMsg), false);
              if (cand) candidates.push(cand);
              fetchedCount++; pendingIds.shift();
            }
            hasMore = Boolean(pendingIds.length || nextToken);
            if (pendingIds.length) break;
            pageToken = nextToken;
            if (!pageToken || candidates.length >= maxTotal) break;
          }
          ctx.saveCursor({sourceKey, cursorValue: hasMore ? pageToken : 'done', pendingCandidates: overflow,
            coverage: {lookbackDays, fetchedCount, hasMore, remaining: overflow.length, pendingMessages: pendingIds, nextPageToken: nextToken}});
          if (hasMore || overflow.length) gaps.push({sourceId: conn.id, sourceLabel: conn.name, kind: 'incomplete_cursor', summary: `${conn.name} 已检查 ${fetchedCount} 封，其余邮件后台继续检查`});
          covered.push(`${conn.name}：已检查 ${fetchedCount} 封`);
        } catch (err) {
          // Keep the unprocessed page, including its current item, for an ordinary retry.
          ctx.saveCursor({sourceKey, cursorValue: pageToken, pendingCandidates: overflow,
            coverage: {lookbackDays, fetchedCount, hasMore: true, pendingMessages: pendingIds, nextPageToken: nextToken}});
          gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: classifyConnectorError(err), summary: `${conn.name} 暂未完成检查：${(err as Error).message}` });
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
          while (!shouldSkipFetch && ctx.canStillRun() && !sourceBudgetDone()) {
            // Strictly use list_messages pagination — never search_messages (200-envelope truncation risk)!
            const listRaw = unwrapMcp(await ctx.duolabase.callConnector(conn.id, 'list_messages', {
              folder: 'INBOX', offset, limit: pageSize
            }, 'duolabase_readonly'));
            const rows: any[] = Array.isArray(listRaw?.messages) ? listRaw.messages
              : Array.isArray(listRaw?.items) ? listRaw.items : [];
            if (!Array.isArray(listRaw?.messages) && !Array.isArray(listRaw?.items)) throw new Error('邮箱列表返回格式暂无法识别，未将本次读取记为空邮箱');
            if (!rows.length) { hasMore = false; offset = 0; break; }
            const batchCands: PresetScanCandidate[] = [];
            let processed = 0;
            let reachedWindow = false;
            for (const row of rows) {
              if (!ctx.canStillRun() || sourceBudgetDone()) { hasMore = true; break; }
              const uid = String(row.uid ?? row.id ?? row.messageId ?? '');
              if (!uid) { processed++; offset++; continue; }
              const received = Date.parse(String(row.date || row.receivedAt || ''));
              if (Number.isFinite(received) && received < Date.now() - lookbackDays * 86400000) { reachedWindow = true; break; }
              const detail = await ctx.duolabase.callConnector(conn.id, 'read_message', { folder: row.folder || 'INBOX', uid: Number(uid), markSeen: false }, 'duolabase_readonly');
              fetchedCount++; processed++; offset++;
              const parsed = parse163Message(row, detail);
              const cand = classifyEmail(conn, parsed, canMark);
              if (cand) batchCands.push(cand);
            }
            pushWithOverflow(batchCands, overflow);
            const total = Number(listRaw?.total ?? 0);
            hasMore = !reachedWindow && (processed < rows.length || Boolean(listRaw?.hasMore) || (total > 0 ? offset < total : rows.length === pageSize));
            if (!hasMore || candidates.length >= maxTotal || !ctx.canStillRun() || sourceBudgetDone()) break;
          }
          ctx.saveCursor({
            sourceKey,
            cursorValue: hasMore ? String(offset) : 'done',
            pendingCandidates: overflow,
            coverage: { lookbackDays, fetchedCount, offset, hasMore, remaining: overflow.length }
          });
          if (hasMore || overflow.length > 0) {
            gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'incomplete_cursor', summary: `${conn.name} 已检查 ${fetchedCount} 封，其余邮件后台继续检查` });
          } else {
            gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: 'unsupported', summary: `${conn.name} 当前仅支持标记已读/星标，不支持移动归档文件夹` });
          }
          covered.push(`${conn.name}：已检查 ${fetchedCount} 封`);
        } catch (err) {
          ctx.saveCursor({sourceKey, cursorValue: String(offset), pendingCandidates: overflow,
            coverage: {lookbackDays, fetchedCount, offset, hasMore: true, remaining: overflow.length}});
          gaps.push({ sourceId: conn.id, sourceLabel: conn.name, kind: classifyConnectorError(err), summary: `${conn.name} 扫描失败：${(err as Error).message}` });
        }
      }
    }

    return {
      candidates,
      gaps,
      coverageSummary: covered.length ? `最近 ${lookbackDays} 天 · ${covered.join(' · ')}`
        : selected.some(c => ['google-gmail', 'netease-163-mail'].includes(c.service)) ? '本轮暂未完成邮箱检查，已有结果保留' : '暂未找到可读取的邮箱',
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
      const msg = unwrapMcp(await ctx.duolabase.callConnector(connectorId, 'read_message', { folder, uid: Number(messageId), markSeen: false }, 'duolabase_readonly'));
      beforeFlags = Array.isArray(msg?.flags) ? msg.flags.map(String) : [...(msg?.seen ? ['Seen'] : []), ...(msg?.flagged ? ['Flagged'] : [])];
    } catch { return {status: 'failed', error: '暂时无法读取邮件的原标记，请重试'}; }

    if (!ctx.canContinue()) return { status: 'failed', error: '助手已停用或撤权' };
    try {
      const remote = await ctx.duolabase.callConnector(connectorId, 'mark_message', {
        folder, uid: Number(messageId), [flag === 'Seen' ? 'seen' : 'flagged']: true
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
    const msg = unwrapMcp(await ctx.duolabase.callConnector(connectorId, 'read_message', { folder, uid: Number(messageId), markSeen: false }, 'duolabase_readonly'));
    const flags = Array.isArray(msg?.flags) ? msg.flags.map(String) : [];
    if (msg?.[flag === 'Seen' ? 'seen' : 'flagged'] === true || flags.some((f: string) => f.toLowerCase().includes(flag.toLowerCase()))) {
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
      folder, uid: Number(messageId), [flag === 'Seen' ? 'seen' : 'flagged']: hadFlag
    }, 'duolabase_full');
    return { ok: true, receipt: { restored: true, flag, value: hadFlag, remote: res } };
  }
};
