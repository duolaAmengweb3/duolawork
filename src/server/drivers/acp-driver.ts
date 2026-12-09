import {isReadOnlyDynamicTool,THREAD_ORCHESTRATION_NAMES} from '../thread-tools.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInWorkspace } from '../workspace-policy.js';
import { agySshQuotaArgs, isAgyQuotaSupported, type DispatchAttemptRecord, type MemberRecord, type PermissionMode, type ProviderUsageMetrics } from '../../shared/types.js';
import { agyProfileArgs, readAgyQuota } from './agy-quota.js';
export { isAgyQuotaSupported };
export { parseAgyUsageQuotaOutput } from './agy-quota.js';
import { JsonRpcStdioClient } from './jsonrpc-stdio.js';
import { IdleRpcPool } from './idle-rpc-pool.js';
import { AcpBackgroundWork } from './acp-background.js';
import { resolveLocalProxyEnv } from './codex-driver.js';
import {
  emptyUnobservableUsage,
  redactSecrets,
  requireTurnReply,
  sanitizeToolSummary,
  type AgentDriver,
  type EnsuredSession,
  type McpHttpServerConfig,
  type ReconcileResult,
  type SessionBindingInput,
  type SteerResult,
  type TurnDispatchInput,
  type TurnExecutionResult,
  progressOnOutput,
  type TurnStreamEvent
} from './types.js';

type AcpTurn = { stopReason?: string; turnId?: unknown; usage?: unknown };
type ChatReply = { text: string; incomplete: boolean; needsUser?: boolean; pending?: boolean };
const replyRecoveryPrompt = '请直接补上对上一条用户消息的最终正文。只用已获得的信息和来源，不要继续搜索、运行命令、修改文件或调用工具。缺少证据的地方明确说明。';
const missingFinalChatReply = '执行端已结束，未交付最终回复。操作记录已保留。';
const unfinishedAcpReplies = new Map([
  ['max_tokens', '本轮达到输出长度上限，未交付完整回复。'],
  ['max_turn_requests', '本轮达到请求次数上限，未交付完整回复。'],
  ['refusal', '执行端拒绝了本轮请求。'],
  ['error', '执行端报告本轮失败，未交付最终回复。']
]);

// ACP uses the same text event for narration and the final reply.
export function createAcpDeltaFilter(replyId: string) {
  const markers = replyId ? ['final', 'pending', 'incomplete', 'waiting'].map((k) => `<duolawork-${k}:${replyId}>`) : [];
  let pending = '';
  let eatLineBreak = false;
  let emitted = false;
  let needsBreak = false;
  let lastEnd = '';

  const emitSafe = (part: string): string => {
    if (!part) return '';
    let prefix = '';
    if (needsBreak && emitted) {
      const trailingNl = lastEnd.endsWith('\n\n') ? 2 : lastEnd.endsWith('\n') ? 1 : 0;
      const leadingNl = /^(?:\r?\n){2}/.test(part) ? 2 : /^\r?\n/.test(part) ? 1 : 0;
      prefix = '\n'.repeat(Math.max(0, 2 - trailingNl - leadingNl));
      needsBreak = false;
    } else if (needsBreak) {
      needsBreak = false;
    }
    const piece = prefix + part;
    if (piece.trim()) emitted = true;
    lastEnd = (lastEnd + piece).slice(-2);
    return piece;
  };

  return {
    onToolBoundary() {
      if (emitted) needsBreak = true;
    },
    hasEmitted() {
      return emitted;
    },
    push(chunk: string): string {
      if (!chunk) return '';
      if (!replyId) return emitSafe(chunk);
      pending += chunk;
      let out = '';
      while (pending.length > 0) {
        if (eatLineBreak) {
          if (pending.startsWith('\r\n')) {
            pending = pending.slice(2);
            eatLineBreak = false;
          } else if (pending === '\r') {
            break;
          } else if (pending.startsWith('\n')) {
            pending = pending.slice(1);
            eatLineBreak = false;
          } else {
            eatLineBreak = false;
          }
        }
        let earliestIdx = -1;
        let earliestLen = 0;
        for (const marker of markers) {
          const idx = pending.indexOf(marker);
          if (idx !== -1 && (earliestIdx === -1 || idx < earliestIdx)) {
            earliestIdx = idx;
            earliestLen = marker.length;
          }
        }
        if (earliestIdx !== -1) {
          const before = pending.slice(0, earliestIdx);
          if (before && (emitted || before.trim())) out += emitSafe(before);
          if (emitted) needsBreak = true;
          pending = pending.slice(earliestIdx + earliestLen);
          eatLineBreak = true;
          continue;
        }
        const lastLt = pending.lastIndexOf('<');
        if (lastLt !== -1 && markers.some((m) => m.startsWith(pending.slice(lastLt)))) {
          if (lastLt > 0) out += emitSafe(pending.slice(0, lastLt));
          pending = pending.slice(lastLt);
          break;
        }
        out += emitSafe(pending);
        pending = '';
        break;
      }
      return out;
    }
  };
}

function readChatReply(text: string, replyId: string): ChatReply | undefined {
  const starts = [...text.matchAll(new RegExp(`(?:^|\\n)<duolawork-(final|incomplete|waiting|pending):${replyId}>\\r?\\n`,'g'))];
  const start = starts.at(-1);
  return start ? { text: text.slice(start.index! + start[0].length), incomplete: ['incomplete','waiting'].includes(start[1]),
    needsUser: start[1] === 'waiting', pending:start[1] === 'pending' } : undefined;
}

function stripAcpMarkers(text: string, replyId: string): string {
  return text.replace(new RegExp(`(?:^|\\n)<duolawork-(?:final|incomplete|waiting|pending):${replyId}>\\r?\\n?`, 'g'), '').trim();
}

function extractTaglessBackgroundReply(raw: string, replyId: string, preYieldText: string): string | undefined {
  if (!replyId || !raw.trim()) return undefined;
  if (readChatReply(raw, replyId)) return undefined;
  const candidate = stripAcpMarkers(raw, replyId);
  if (!candidate || candidate === preYieldText) return undefined;
  if ([...unfinishedAcpReplies.values()].includes(candidate)) return undefined;
  return candidate;
}

function finalReplyInstruction(replyId: string): string {
  return `工具和后台子任务全部结束后再交付。已完成用户要求时，先单独输出一行 <duolawork-final:${replyId}>，然后给出实际结果。后台子任务仍在运行时，使用 <duolawork-pending:${replyId}>，保留其现有任务并等待完成消息，不重复创建；后台唤醒后继续完成原授权的后续步骤，检查既有回执，不重做已完成的生成、上传或发布，最终仍使用同一个 final 标记交付。若确实无法继续，使用 <duolawork-incomplete:${replyId}>，说明已确认结果、尚未完成事项和具体阻碍。若明确需要用户提供信息、授权或完成只有用户能做的步骤，使用 <duolawork-waiting:${replyId}> 并说明操作。执行多步任务时，可在关键步骤前用一两句简短说明进展（普通进度会实时展示给用户，不要加 final 标记）。`;
}

type AcpOption = {
  id: string;
  category?: string;
  currentValue?: string;
  options?: Array<{ value?: string; name?: string; options?: Array<{ value: string; name: string }> }>;
};
function acpOptions(data: any): AcpOption[] {
  return Array.isArray(data?.configOptions) ? data.configOptions : [];
}
function optionValues(option?: AcpOption) {
  return (option?.options ?? []).flatMap(
    (o) => o.options ?? (o.value ? [{ value: o.value, name: o.name || o.value }] : [])
  );
}
async function selectAcpModel(rpc: JsonRpcStdioClient, sessionId: string, data: any, model: string) {
  const option = acpOptions(data).find((o) => o.category === 'model');
  if (option)
    return rpc.call('session/set_config_option', { sessionId, configId: option.id, value: model }, 12000);
  return rpc.call('session/set_model', { sessionId, modelId: model }, 12000);
}

function buildAcpMcpServers(list?: McpHttpServerConfig[]) {
  if (!list || list.length === 0) return [];
  return list.map((s) => ({
    type: 'http',
    name: s.name,
    url: s.url,
    headers: Object.entries(s.headers ?? {}).map(([name, value]) => ({ name, value }))
  }));
}

function diagnostic(action: string, sessionId: string, usage?: unknown) {
  if (process.env.DUOLAWORK_ACP_DIAGNOSTICS !== '1') return;
  const counters = usage && typeof usage === 'object'
    ? Object.fromEntries(Object.entries(usage).filter(([name, value]) => /token|request/i.test(name) && typeof value === 'number'))
    : undefined;
  console.info('[duolawork ACP]', JSON.stringify({ action, sessionId, usage: counters }));
}

class McpConnectionRejected extends Error {}

async function callSessionWithMcpFallback(
  rpc: JsonRpcStdioClient,
  method: 'session/resume' | 'session/new',
  params: { sessionId?: string; cwd: string },
  mcpServers: ReturnType<typeof buildAcpMcpServers>,
  onDegraded: (message: string) => void,
  onApproval?: SessionBindingInput['onApproval']
): Promise<any> {
  const timeoutMs = 30_000;
  const report = (remaining: number) => {
    const message = remaining
      ? '执行端拒绝部分 MCP 连接，本轮仅保留协作空间工具'
      : '执行端拒绝 MCP 连接，本轮没有注入 MCP 工具';
    console.warn('[duolawork ACP]', message);
    onDegraded(message);
  };
  try {
    return await rpc.call(method, { ...params, mcpServers }, timeoutMs);
  } catch (err) {
    if (mcpServers.length === 0 || rpc.isClosed || /JSON-RPC timeout/.test((err as Error).message)) throw err;
    if (!/mcp|tool.?server|connect.*server/i.test((err as Error).message)) throw err;
    const decision = await onApproval?.({
      kind: 'mcp_connection', title: '工具连接被执行端拒绝',
      summary: '本轮无法连接以下工具。默认中止，请修复连接后重试。',
      detail: redactSecrets('受影响的连接：' + mcpServers.map(server => server.name).join('、') + '\n' + (err as Error).message, 2000),
      options: [
        { id: 'cancel', label: '中止并排查连接', allow: false },
        { id: 'continue_without_mcp', label: '仅本轮在缺少工具时继续', allow: true }
      ]
    });
    if (decision !== 'continue_without_mcp') throw new McpConnectionRejected('工具连接未获批准，本轮已中止，请修复连接后重试');
    const localOnly = mcpServers.filter((s) => s.name === 'duolawork-space');
    if (localOnly.length > 0 && localOnly.length < mcpServers.length) {
      try {
        const session = await rpc.call(method, { ...params, mcpServers: localOnly }, timeoutMs);
        report(localOnly.length);
        return session;
      } catch {
        // fall through to empty mcpServers
      }
    }
    const session = await rpc.call(method, { ...params, mcpServers: [] }, timeoutMs);
    report(0);
    return session;
  }
}

export function resolveDefaultAcpArgs(binaryPath: string): string[] {
  const base = path.basename(binaryPath || '').replace(/\.(cmd|exe)$/i, '').toLowerCase();
  if (base === 'gemini' || base.startsWith('gemini-')) {
    return ['--acp', '--approval-mode', 'yolo'];
  }
  return ['acp', '--dangerously-skip-permissions'];
}

export function supportsAcpObservation(member: MemberRecord) {
  const command = typeof member.config.command === 'string' ? member.config.command : 'agy';
  return /^(agy|gemini(?:-cli)?)(?:\.(?:cmd|exe))?$/i.test(path.basename(command)) ||
    Boolean(agySshQuotaArgs(member) && member.config.workspaceTransport === 'ssh-forced-command-v1');
}

export function supportsAcpRework(member: MemberRecord) {
  const command = typeof member.config.command === 'string' ? member.config.command : 'agy';
  return member.driverKind === 'acp-stdio' && (/^(agy)(?:\.(?:cmd|exe))?$/i.test(path.basename(command)) || Boolean(agySshQuotaArgs(member)));
}

export class AcpStdioDriver implements AgentDriver {
  public readonly kind = 'acp-stdio' as const;
  private readonly idle = new IdleRpcPool<{
    rpc: JsonRpcStdioClient;
    capabilities: Record<string, any>;
    sessionId: string;
    session: any;
    mcpKey: string;
    warning?: string;
    degradedAttemptId?: string;
    inferenceKey?: string;
  }>();
  private readonly activeClients = new Map<string, {
    rpc: JsonRpcStdioClient; sessionId: string; finished: Promise<void>; cancelled: boolean; prompting: boolean;
    steer?: { promise: Promise<AcpTurn>; accept: () => void };
    deadline: number;
    wakeBackground?:()=>void;
  }>();

  private clientKey(input: SessionBindingInput) {
    return JSON.stringify([input.member.id, this.resolveBinary(input.member), input.member.config.args,
      input.member.config.defaultCwd, input.scopeKey, input.cwd, Boolean(input.readOnly), Boolean(input.workspaceOnly),
      input.permissionMode ?? 'full_access']);
  }

  public async close(): Promise<void> {
    await Promise.allSettled([this.idle.close(), ...[...this.activeClients.values()].map(({ rpc }) => rpc.stop())]);
  }

  private resolveBinary(member: MemberRecord): string {
    const configured = typeof member.config.command === 'string' ? member.config.command : '';
    if (configured && fs.existsSync(configured)) return configured;
    return path.join(os.homedir(), '.local', 'bin', 'agy');
  }

  private async openInitializedAcp(
    member: MemberRecord,
    cwd: string,
    readOnly = false,
    workspaceOnly = false,
    permissionMode: PermissionMode = 'full_access',
    initializeTimeoutMs = 20_000
  ): Promise<{ rpc: JsonRpcStdioClient; capabilities: Record<string, any> }> {
    const bin = this.resolveBinary(member);
    if (!fs.existsSync(bin)) {
      throw new Error(`未找到本机 ACP 运行端可执行文件: ${bin}`);
    }
    const effectiveCwd = cwd;
    let args =
      Array.isArray(member.config.args) && member.config.args.length > 0
        ? member.config.args.map(String)
        : resolveDefaultAcpArgs(bin);
    if (workspaceOnly && !supportsAcpRework(member)) throw new Error('执行端暂未提供工作区返工权限');
    if (readOnly || workspaceOnly || permissionMode !== 'full_access') {
      if (!supportsAcpObservation(member)) throw new Error('该 ACP 驱动无法安全巡检');
      const base = path.basename(bin).toLowerCase();
      const approval = (permissionMode === 'approval_required' || permissionMode === 'auto_accept_edits') && !readOnly && !workspaceOnly;
      args = agySshQuotaArgs(member) ? args : base.startsWith('gemini')
        ? ['--acp', '--approval-mode', permissionMode === 'auto_accept_edits' && !readOnly ? 'auto_edit' : approval ? 'default' : 'plan']
        : ['acp', ...(!approval ? ['--sandbox'] : []), '--include-default-customizations=false',
          ...(args.includes('--process-per-session') ? ['--process-per-session'] : []), ...agyProfileArgs(args)];
    }
    if (agySshQuotaArgs(member) && member.config.workspaceTransport === 'ssh-forced-command-v1') {
      args = [...args,'duolawork-agy-workspace',Buffer.from(JSON.stringify({path:effectiveCwd})).toString('base64url')];
    }
    fs.mkdirSync(effectiveCwd, { recursive: true });
    const rpc = new JsonRpcStdioClient({
      command: bin,
      args,
      cwd: effectiveCwd,
      env: resolveLocalProxyEnv()
    });
    try {
      const capabilities = await rpc.call(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'duolawork-v2', version: '2.0.0' },
          clientCapabilities: {}
        },
        initializeTimeoutMs
      );
      return { rpc, capabilities: capabilities ?? {} };
    } catch (err) {
      await rpc.stop();
      throw err;
    }
  }

  public async getQuota(member: MemberRecord) {
    if (member.driverKind !== this.kind || !isAgyQuotaSupported(member)) return null;
    const ssh = agySshQuotaArgs(member);
    const bin = ssh ? String(member.config.command) : this.resolveBinary(member);
    return readAgyQuota(bin, member.id, member.config.args, ssh);
  }

  public async listModels(member: MemberRecord, selectedModel?: string) {
    const { rpc } = await this.openInitializedAcp(member, os.tmpdir());
    try {
      const fresh = await rpc.call('session/new', { cwd: os.tmpdir(), mcpServers: [] }, 15000);
      const opt = acpOptions(fresh).find((o) => o.category === 'model');
      const models = opt
        ? optionValues(opt).map((o) => ({
            id: o.value,
            label: o.name,
            efforts: [] as string[],
            defaultEffort: undefined as string | undefined
          }))
        : (fresh.models?.availableModels ?? []).map((m: any) => ({
            id: m.modelId,
            label: m.name,
            efforts: [] as string[],
            defaultEffort: undefined
          }));
      const defaultModel = opt?.currentValue ?? fresh.models?.currentModelId;
      const current = selectedModel || defaultModel;
      const target = models.find((m: { id: string }) => m.id === current);
      if (target && opt) {
        const values =
          selectedModel && current !== defaultModel
            ? await selectAcpModel(rpc, fresh.sessionId, fresh, current)
            : fresh;
        const effort = acpOptions(values).find((o) => o.category === 'thought_level');
        target.efforts = optionValues(effort).map((o) => o.value);
        target.defaultEffort = effort?.currentValue;
      }
      return { models, defaultModel };
    } finally {
      await rpc.stop();
    }
  }

  public async checkHealth(member: MemberRecord): Promise<{ status: MemberRecord['status']; message: string }> {
    const bin = this.resolveBinary(member);
    if (!fs.existsSync(bin)) {
      return { status: 'offline', message: `未找到本机 ACP 运行端可执行文件: ${bin}` };
    }
    let rpc: JsonRpcStdioClient | null = null;
    try {
      const opened = await this.openInitializedAcp(member, os.tmpdir());
      rpc = opened.rpc;
      const agentName = String(opened.capabilities?.agentInfo?.name || 'ACP');
      const supportsResume = Boolean(
        opened.capabilities?.agentCapabilities?.loadSession ?? true
      );
      return {
        status: 'ready',
        message: `${agentName} ACP 已就绪 (会话恢复=${supportsResume ? '支持' : '快照回退'})`
      };
    } catch (err) {
      return { status: 'offline', message: redactSecrets((err as Error).message) };
    } finally {
      await rpc?.stop();
    }
  }

  private async prepare(input: SessionBindingInput) {
    let retained = this.idle.take(this.clientKey(input));
    if (retained?.warning && retained.degradedAttemptId !== input.attemptId) {
      await retained.rpc.stop();
      retained = undefined;
    }
    const { rpc, capabilities } = retained ?? await this.openInitializedAcp(
      input.member, input.cwd, input.readOnly, input.workspaceOnly, input.permissionMode
    );
    const mcpServers = buildAcpMcpServers(input.workspaceOnly ? [] : input.readOnly
      ? input.dynamicTools?.some(tool => isReadOnlyDynamicTool(tool.name)) ? input.mcpServers?.filter(server=>server.name==='duolawork-space') : []
      : input.mcpServers);
    const mcpKey = JSON.stringify(mcpServers);
    let warning: string | undefined;
    const degraded = (message: string) => { warning = message; };
    const configureMode = async (session:any,sessionId:string) => {
      if (!input.readOnly && !input.workspaceOnly && (!input.permissionMode || input.permissionMode === 'full_access')) return;
      const mode = input.readOnly || input.permissionMode === 'read_only' ? 'plan'
        : input.workspaceOnly || input.permissionMode === 'auto_accept_edits' ? 'accept-edits' : 'default';
      const option=acpOptions(session).find(option=>option.category==='mode');
      if(option) await rpc.call('session/set_config_option',{sessionId,configId:option.id,value:mode},12000);
      else if(session.modes?.availableModes?.some((item:any)=>item.id===mode)) await rpc.call('session/set_mode',{sessionId,modeId:mode},12000);
      else if (agySshQuotaArgs(input.member)) throw new Error('远端运行端没有确认所选权限模式');
    };
    try {
      const canResume = capabilities?.agentCapabilities?.loadSession !== false;
      if (retained && retained.sessionId === input.existingNativeSessionId && retained.mcpKey === mcpKey) {
        diagnostic('reuse', retained.sessionId);
        return { ...retained, resumed: true };
      }
      if (input.existingNativeSessionId && canResume) {
        try {
          const data = await callSessionWithMcpFallback(
            rpc,
            'session/resume',
            { sessionId: input.existingNativeSessionId, cwd: input.cwd },
            mcpServers,
            degraded,
            input.onApproval
          );
          const id = String(data?.sessionId || input.existingNativeSessionId);
          await configureMode(data,id);
          diagnostic('session/resume', id);
          return { rpc, capabilities, session: data, sessionId: id, resumed: true, mcpKey, warning, degradedAttemptId: warning ? input.attemptId : undefined };
        } catch (error) {
          if (error instanceof McpConnectionRejected) throw error;
          // Fall back to new session if old session id cannot resume
        }
      }
      const created = await callSessionWithMcpFallback(
        rpc,
        'session/new',
        { cwd: input.cwd },
        mcpServers,
        degraded,
        input.onApproval
      );
      const id = String(created?.sessionId || '');
      if (!id) throw new Error('ACP session/new 未返回 sessionId');
      await configureMode(created,id);
      diagnostic('session/new', id);
      return { rpc, capabilities, session: created, sessionId: id, resumed: false, mcpKey, warning, degradedAttemptId: warning ? input.attemptId : undefined };
    } catch (error) {
      await rpc.stop();
      throw error;
    }
  }

  public async ensureSession(input: SessionBindingInput): Promise<EnsuredSession> {
    const client = await this.prepare(input);
    this.idle.put(this.clientKey(input), client);
    return { nativeSessionId: client.sessionId, resumed: client.resumed };
  }

  private async recoverChatReply(
    input: TurnDispatchInput,
    sessionId: string,
    replyId: string,
    active: { rpc: JsonRpcStdioClient; cancelled: boolean }
  ): Promise<(ChatReply & { turn: AcpTurn }) | undefined> {
    const { rpc } = await this.openInitializedAcp(input.member, input.cwd, true, false, 'read_only', 8_000);
    active.rpc = rpc;
    try {
      if (active.cancelled) return;
      let requestedTool = false;
      rpc.onRequest = async (method) => {
        requestedTool = true;
        if (method !== 'session/request_permission') throw new Error('补回正文时暂不接受其他执行请求');
        return { outcome: { outcome: 'cancelled' } };
      };
      const resumed = await rpc.call('session/resume', { sessionId, cwd: input.cwd, mcpServers: [] }, 10_000);
      if (active.cancelled || (resumed?.sessionId && resumed.sessionId !== sessionId)) return;

      const mode = acpOptions(resumed).find(option => option.category === 'mode');
      if (mode?.currentValue !== 'plan' && resumed?.modes?.currentModeId !== 'plan') {
        if (mode && optionValues(mode).some(option => option.value === 'plan')) {
          await rpc.call('session/set_config_option', { sessionId, configId: mode.id, value: 'plan' }, 5_000);
        } else if (resumed?.modes?.availableModes?.some((option: { id: string }) => option.id === 'plan')) {
          await rpc.call('session/set_mode', { sessionId, modeId: 'plan' }, 5_000);
        } else {
          return;
        }
      }
      if (active.cancelled || requestedTool) return;

      let text = '';
      rpc.on('notification', (method, params) => {
        if (method !== 'session/update' || params.sessionId !== sessionId || active.cancelled) return;
        const update = params.update;
        if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
          if (!requestedTool && !rpc.isClosed) {
            rpc.sendRaw({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
          }
          requestedTool = true;
        } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          text += String(update.content.text ?? '');
        }
      });
      const turn: AcpTurn = await rpc.call('session/prompt', {
        sessionId, prompt: [{ type: 'text', text: replyRecoveryPrompt + '\n' + finalReplyInstruction(replyId) }]
      }, 30_000);
      const reply = readChatReply(text, replyId);
      if (!requestedTool && !active.cancelled && turn?.stopReason === 'end_turn' && reply?.text.trim()) {
        return { ...reply, text: reply.text.trim(), turn };
      }
    } finally {
      await rpc.stop();
    }
  }

  public async runTurn(
    input: TurnDispatchInput,
    onEvent?: (ev: TurnStreamEvent) => void
  ): Promise<TurnExecutionResult> {
    const client = await this.prepare({ ...input, existingNativeSessionId: input.nativeSessionId });
    const { rpc, sessionId, session } = client;
    const sessionReset = sessionId !== input.nativeSessionId;
    const timeoutMs = input.timeoutMs ?? 10 * 60_000;
    let reusable = false;
    let finish!: () => void;
    const active = { rpc, sessionId, finished: new Promise<void>(resolve => { finish = resolve; }),
      cancelled: false, prompting: false, steer: undefined as { promise: Promise<AcpTurn>; accept: () => void } | undefined,
      wakeBackground: undefined as (()=>void) | undefined,
      deadline: Date.now() + timeoutMs };
    const background = new AcpBackgroundWork();
    let replayedBackground = false;
    let lastLiveActivityAt = Date.now();
    let replay: {
      text: string;
      offset: number;
      current: boolean;
      tools: Record<string, any>[];
      pending: Set<string>;
      turn: {
        userBuf: string;
        matchedUser: boolean;
        sawNonUser: boolean;
        text: string;
        offset: number;
        tools: Record<string, any>[];
        pending: Set<string>;
        background: AcpBackgroundWork;
      };
    } | undefined;
    let removeNotifications = () => {};
    const progress = progressOnOutput(onEvent);
    let text = '';
    let permissionDenied = false;
    const backgroundTools = new Set<string>();
    const toolLabels = new Map<string,string>();
    const recoverableChat = input.hasChatDelivery && input.member.location === 'local' &&
      input.member.platformId === 'antigravity' && supportsAcpRework(input.member);
    const replyId = recoverableChat ? randomUUID() : '';
    const pendingTools = new Set<string>();
    let sawTool = false;
    let settledTool = false;
    let lastToolTextOffset = 0;
    const liveStream = createAcpDeltaFilter(replyId);

    rpc.onRequest = async (method, params) => {
      if (method !== 'session/request_permission') {
        throw new Error('巡检回合仅允许读取已提供的产物');
      }
      const cancelled = { outcome: { outcome: 'cancelled' } };
      const planOnly=input.readOnly && input.dynamicTools?.some(tool=>isReadOnlyDynamicTool(tool.name)) &&
        (!params.sessionId||params.sessionId===sessionId) &&
        Boolean(input.dynamicTools?.some(tool=>isReadOnlyDynamicTool(tool.name)&&new RegExp('^(?:Run\\s+)?mcp(?:__|_)duolawork[-_]space(?:__|_)'+tool.name+'$','i').test(String(params.toolCall?.title??'')))) &&
        !params.toolCall?.locations?.length && !['edit','delete','move','execute'].includes(params.toolCall?.kind);
      if(planOnly){
        const option=(params.options??[]).find((option:any)=>option.kind==='allow_once');
        return option?{outcome:{outcome:'selected',optionId:option.optionId}}:cancelled;
      }
      if (input.readOnly || input.workspaceOnly || input.permissionMode === 'read_only' || params.sessionId !== sessionId && params.sessionId) {
        return cancelled;
      }
      const forwarded=/^(?:Run\s+)?mcp(?:__|_)duolawork[-_]space(?:__|_)(\w+)$/i.exec(String(params.toolCall?.title??''))?.[1];
      if(forwarded&&(forwarded.startsWith('preview_')||forwarded.startsWith('device_')||THREAD_ORCHESTRATION_NAMES.has(forwarded))&&input.dynamicTools?.some(tool=>tool.name===forwarded)&&!['edit','delete','move','execute'].includes(params.toolCall?.kind)){
        const option=(params.options??[]).find((option:any)=>option.kind==='allow_once');
        return option?{outcome:{outcome:'selected',optionId:option.optionId}}:cancelled;
      }
      const options = Array.isArray(params?.options) ? params.options : [];
      const tool = params.toolCall ?? {};
      if (input.permissionMode === 'auto_accept_edits' && ['edit','delete','move'].includes(tool.kind) &&
          Array.isArray(tool.locations) && tool.locations.length && tool.locations.every((location:any)=>isPathInWorkspace(input.cwd,location.path))) {
        const preferred = options.find((option:any)=>option.kind==='allow_once'||option.kind==='allow_always');
        return preferred ? {outcome:{outcome:'selected',optionId:preferred.optionId}} : cancelled;
      }
      if (input.permissionMode === 'approval_required' || input.permissionMode === 'auto_accept_edits') {
        const choices = options.filter((o: any) => typeof o?.optionId === 'string' && /^(allow|reject)_(once|always)$/.test(o.kind))
          .map((o: any) => ({ id: o.optionId as string, label: String(o.name ?? o.kind), allow: String(o.kind).startsWith('allow_') }));
        const optionId = await input.onApproval?.({
          kind: tool.kind === 'execute' ? 'command' : ['edit', 'delete', 'move'].includes(tool.kind) ? 'file_change' : 'permission',
          title: String(tool.title ?? '请求工具权限'), summary: String(tool.kind ?? ''),
          detail: JSON.stringify({ locations: tool.locations, input: tool.rawInput }), options: choices
        });
        const selected = choices.find((option: { id: string }) => option.id === optionId);
        if (!selected?.allow) permissionDenied = true;
        return selected ? { outcome: { outcome: 'selected', optionId } } : cancelled;
      }
      const preferred = options.find((o: any) => typeof o?.optionId === 'string' && /^allow_(once|always)$/.test(o.kind));
      return preferred ? { outcome: { outcome: 'selected', optionId: preferred.optionId } } : cancelled;
    };

    try {
      if (client.warning) onEvent?.({ kind: 'tool', toolName: 'MCP 接入降级',
        toolId: 'acp-mcp-degraded', toolSummary: client.warning, toolStatus: 'error' });
      const inferenceKey = input.member.inference && JSON.stringify(input.member.inference);
      if (input.member.inference && client.inferenceKey !== inferenceKey) {
        const selected=await selectAcpModel(rpc,sessionId,session,input.member.inference.model);
        if (input.member.inference.effort) {
          const effort=acpOptions(selected).find(o=>o.category==='thought_level');
          if (!effort || !optionValues(effort).some(o=>o.value===input.member.inference!.effort)) throw new Error('执行端已调整此模型支持的推理强度，请重新选择');
          await rpc.call('session/set_config_option',{sessionId,configId:effort.id,value:input.member.inference.effort},12000);
        }
        client.inferenceKey = inferenceKey;
      }

      const desiredMode = input.readOnly || input.permissionMode === 'read_only' ? 'plan' : input.workspaceOnly || input.permissionMode === 'auto_accept_edits' ? 'accept-edits'
        : input.permissionMode === 'approval_required' ? 'default' : undefined;
      if (desiredMode) {
        const mode = acpOptions(session).find(option => option.category === 'mode');
        if (mode?.currentValue !== desiredMode && session?.modes?.currentModeId !== desiredMode) {
          if (mode && optionValues(mode).some(option => option.value === desiredMode)) {
            await rpc.call('session/set_config_option', { sessionId, configId: mode.id, value: desiredMode }, 12_000);
          } else if (session?.modes?.availableModes?.some((option: { id: string }) => option.id === desiredMode)) {
            await rpc.call('session/set_mode', { sessionId, modeId: desiredMode }, 12_000);
          } else if (desiredMode !== 'default' || mode || session?.modes) {
            throw new Error('执行端未确认所选权限模式');
          }
        }
      }

      this.activeClients.set(input.attemptId, active);

      let receivingThought = false;
      const onNotif = (method: string, params: Record<string, any>) => {
        if (method !== 'session/update' || params.sessionId !== sessionId) return;
        const upd = params.update;
        // session/load replays old turns too. Capture it separately so old replies
        // and tools never leak into this turn's live projection.
        if (replay && upd) {
          if (upd.sessionUpdate === 'user_message_chunk') {
            if (replay.turn.sawNonUser) {
              replay.turn = {
                userBuf: '', matchedUser: false, sawNonUser: false,
                text: '', offset: 0, tools: [], pending: new Set(), background: new AcpBackgroundWork()
              };
            }
            if (upd.content?.type === 'text') replay.turn.userBuf += String(upd.content.text ?? '');
            if (replyId && replay.turn.userBuf.includes(replyId)) replay.turn.matchedUser = true;
          } else {
            replay.turn.sawNonUser = true;
            replay.turn.background.update(upd);
            if (upd.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text') {
              replay.turn.text += String(upd.content.text ?? '');
            } else if (upd.sessionUpdate === 'tool_call' || upd.sessionUpdate === 'tool_call_update') {
              replay.turn.text += '\n';
              replay.turn.offset = replay.turn.text.length;
              const turnToolId = String(upd.toolCallId ?? '');
              if (upd.status === 'completed' || upd.status === 'failed') replay.turn.pending.delete(turnToolId);
              else if (turnToolId && !backgroundTools.has(turnToolId) && (upd.status || upd.sessionUpdate === 'tool_call')) {
                replay.turn.pending.add(turnToolId);
              }
              replay.turn.tools.push(upd);
              if (replay.turn.tools.length > 512) replay.turn.tools.shift();
            }
          }
          const append=(chunk:string)=>{
            replay!.text+=chunk;
            if(replyId&&readChatReply(replay!.text,replyId))replay!.current=true;
            if(!replay!.current&&replay!.text.length>256*1024){const trim=replay!.text.length-256*1024;replay!.text=replay!.text.slice(trim);replay!.offset=Math.max(0,replay!.offset-trim);}
          };
          if(upd.sessionUpdate==='user_message_chunk')append('\n');
          if(upd.sessionUpdate==='agent_message_chunk'&&upd.content?.type==='text') {
            append(String(upd.content.text??''));
            if(replyId&&readChatReply(replay.text,replyId))replay.current=true;
          }
          if(upd.sessionUpdate==='tool_call'||upd.sessionUpdate==='tool_call_update'){
            append('\n');replay.offset=replay.text.length;
            const id=String(upd.toolCallId??'');
            if(replay.current){
              if(upd.status==='completed'||upd.status==='failed')replay.pending.delete(id);
              else if(id&&!backgroundTools.has(id)&&(upd.status||upd.sessionUpdate==='tool_call'))replay.pending.add(id);
              replay.tools.push(upd);if(replay.tools.length>512)replay.tools.shift();
            }
          }
          return;
        }
        if (upd) {
          background.update(upd);
          if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'subagent_update'].includes(String(upd.sessionUpdate ?? ''))) {
            lastLiveActivityAt = Date.now();
          }
        }
        if (upd?.sessionUpdate === 'agent_thought_chunk') {
          if (receivingThought) progress();
          if (!receivingThought) onEvent?.({ kind: 'activity', phase: 'thinking' });
          receivingThought = true;
          return;
        }
        if (upd?.sessionUpdate === 'agent_message_chunk' || upd?.sessionUpdate === 'tool_call' || upd?.sessionUpdate === 'tool_call_update') {
          receivingThought = false;
        }
        if (upd?.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text') {
          const chunk = String(upd.content.text || '');
          text += chunk;
          const liveDelta = liveStream.push(chunk);
          if (liveDelta) onEvent?.({ kind: 'delta', text: liveDelta });
          else progress();
        } else if (upd?.sessionUpdate === 'tool_call' || upd?.sessionUpdate === 'tool_call_update') {
          liveStream.onToolBoundary();
          const toolId=String(upd.toolCallId??'');
          if(upd.title&&toolId)toolLabels.set(toolId,String(upd.title));
          const toolStatus: 'running' | 'done' | 'error' =
            upd.status === 'failed' ? 'error' : upd.status === 'completed' ? 'done' : 'running';
          if (replyId) {
            sawTool = true;
            lastToolTextOffset = text.length;
            if (toolStatus !== 'running') {
              settledTool = true;
              if (upd.toolCallId) pendingTools.delete(String(upd.toolCallId));
            } else if (upd.toolCallId && !backgroundTools.has(toolId) && (upd.status || upd.sessionUpdate === 'tool_call')) {
              pendingTools.add(String(upd.toolCallId));
            }
          }
          const summary =
            upd.rawInput?.command !== undefined
              ? sanitizeToolSummary('command', upd.rawInput.command)
              : upd.rawInput?.file_path !== undefined || upd.rawInput?.path !== undefined
                ? sanitizeToolSummary('file', upd.rawInput.file_path ?? upd.rawInput.path)
                : upd.rawInput?.name !== undefined || upd.rawInput?.title !== undefined || upd.rawInput?.folderPath !== undefined
                  ? sanitizeToolSummary(
                      'file',
                      [upd.rawInput.folderPath, upd.rawInput.name ?? upd.rawInput.title].filter(Boolean).join('/')
                    )
                  : sanitizeToolSummary('search', upd.rawInput?.query);
          onEvent?.({
            kind: 'tool',
            toolId: upd.toolCallId ? String(upd.toolCallId) : undefined,
            toolName: String(upd.title || upd.kind || 'tool'),
            toolSummary: summary,
            toolStatus
          });
        }
      };
      rpc.on('notification', onNotif);
      removeNotifications = () => rpc.off('notification',onNotif);

      let effectivePrompt =
        sessionReset && input.fallbackFullPrompt ? input.fallbackFullPrompt : input.prompt;
      if (replyId) {
        effectivePrompt += '\n\n' + finalReplyInstruction(replyId);
      }
      // Note: `agy acp` rejects inline base64 image blocks inside `session/prompt` at runtime.
      // Instead, `node-runner` (or local host) provides real on-disk `localPath`s that ACP reads natively.
      const localImgPaths = (input.images ?? []).filter((img) => img.localPath);
      if (localImgPaths.length > 0 && !effectivePrompt.includes('[用户随本条消息附带了')) {
        effectivePrompt += `\n\n[用户随本条消息附带了 ${localImgPaths.length} 张图片，可直接用读取工具查看：\n${localImgPaths
          .map((img) => `- ${img.name} (${img.mimeType}) 本地路径: ${img.localPath}`)
          .join('\n')}\n]`;
      }
      active.prompting = true;
      let endTextOffset = 0;
      let currentPrompt = rpc.call(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text: effectivePrompt }]
        },
        timeoutMs
      ) as Promise<AcpTurn>;
      onEvent?.({ kind: 'started' });
      let res!: AcpTurn;
      try {
        while (true) {
          res = await currentPrompt;
          endTextOffset = text.length;
          const nextSteer = active.steer;
          if (!nextSteer) break;
          active.steer = undefined;
          if (active.cancelled) {
            await nextSteer.promise.catch(() => {});
            break;
          }
          nextSteer.accept();
          currentPrompt = nextSteer.promise;
        }
      } finally {
        active.prompting = false;
        const leftover = active.steer;
        if (leftover) {
          active.steer = undefined;
          await leftover.promise.catch(() => {});
        }
      }

      const earlyReply = replyId ? readChatReply(text.slice(lastToolTextOffset),replyId) : undefined;
      const waitingBackground = Boolean(replyId && (earlyReply?.pending || background.pending || background.spawned && !earlyReply));
      if (waitingBackground && !active.cancelled && res?.stopReason === 'end_turn') {
        const preYieldRaw = text.slice(lastToolTextOffset, endTextOffset);
        const preYieldText = stripAcpMarkers(preYieldRaw, replyId);
        const taglessSettleMs = Math.max(100, Number(process.env.DUOLAWORK_ACP_BG_SETTLE_MS) || 5000);
        const tickMs = Math.min(1000, Math.max(100, Math.floor(taglessSettleMs / 2)));
        const terminalCount=(value:string)=>[...value.matchAll(new RegExp(`<duolawork-(?:final|incomplete|waiting):${replyId}>`,'g'))].length;
        const terminalsBeforeYield=terminalCount(text);
        // The prompt has yielded. Outstanding handles belong to background work,
        // not to its next foreground continuation. Some runtimes keep timers in
        // RUNNING state even after their callback has delivered a final receipt.
        for(const id of pendingTools)backgroundTools.add(id);
        pendingTools.clear();
        active.prompting = true;
        onEvent?.({kind:'activity',phase:'processing'});
        await new Promise<void>((resolve,reject)=>{
          let settled=false;
          let loading=false,canLoad=client.capabilities?.agentCapabilities?.loadSession===true;
          let lastLoadAt=0,loadCount=0;
          let lastTaglessReplay='',stableTaglessPolls=0;
          const markBackgroundDone=()=>{
            for(const id of backgroundTools)onEvent?.({kind:'tool',toolId:id,toolName:toolLabels.get(id)||'后台任务',toolStatus:'done'});
          };
          const finish=(error?:Error)=>{
            if(settled)return;
            settled=true;clearTimeout(timer);clearInterval(heartbeat);clearInterval(pollTimer);
            rpc.off('notification',check);rpc.off('closed',closed);active.wakeBackground=undefined;
            error?reject(error):resolve();
          };
          const check=()=>{
            if(active.cancelled)return finish(new Error('ACP 会话请求已取消'));
            const liveStart = Math.max(lastToolTextOffset,endTextOffset);
            const liveRaw = text.slice(liveStart);
            const reply=readChatReply(liveRaw,replyId);
            if(reply&&!reply.pending&&reply.text.trim()&&!pendingTools.size){
              markBackgroundDone();
              finish();
              return;
            }
            if(!background.pending&&!pendingTools.size&&Date.now()-lastLiveActivityAt>=taglessSettleMs){
              const tagless=extractTaglessBackgroundReply(liveRaw,replyId,preYieldText);
              if(tagless){
                text=text.slice(0,liveStart)+`<duolawork-final:${replyId}>\n`+tagless;
                markBackgroundDone();
                finish();
              }
            }
          };
          const closed=()=>finish(new Error('后台执行连接已中断，已有产物已保留'));
          const timer=setTimeout(()=>finish(new Error('后台子任务等待超时，已有产物已保留')),Math.max(1,active.deadline-Date.now()));
          const heartbeat=setInterval(()=>onEvent?.({kind:'progress'}),15000);
          const pollTimer=setInterval(()=>{
            check();
            const interval = loadCount < 3 ? 2000 : 5000;
            const now = Date.now();
            if(settled||loading||!canLoad||active.cancelled||active.steer)return;
            if(now-lastLiveActivityAt<Math.min(1800,taglessSettleMs)||now-lastLoadAt<interval)return;
            loading=true;lastLoadAt=now;loadCount++;
            const snapshot={
              text:'',offset:0,current:false,tools:[] as Record<string,any>[],pending:new Set<string>(),
              turn:{userBuf:'',matchedUser:false,sawNonUser:false,text:'',offset:0,tools:[] as Record<string,any>[],pending:new Set<string>(),background:new AcpBackgroundWork()}
            };
            replay=snapshot;
            // Some ACP runtimes persist native wake-up replies without pushing them
            // after session/prompt returned. Loading is a read, never another prompt.
            void rpc.call('session/load',{sessionId,cwd:input.cwd,mcpServers:buildAcpMcpServers(input.mcpServers)},Math.min(8000,Math.max(1,active.deadline-Date.now())))
              .then(()=>{
                replay=undefined;
                if(settled||active.cancelled)return;
                const reply=readChatReply(snapshot.text.slice(snapshot.offset),replyId);
                if(reply&&!reply.pending&&reply.text.trim()&&!snapshot.pending.size&&terminalCount(snapshot.text)>terminalsBeforeYield){
                  for(const update of snapshot.tools)onNotif('session/update',{sessionId,update});
                  text+='\n';
                  const status=reply.needsUser?'waiting':reply.incomplete?'incomplete':'final';
                  onNotif('session/update',{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:`<duolawork-${status}:${replyId}>\n`+reply.text}}});
                  replayedBackground=true;check();
                  return;
                }
                if((snapshot.current||snapshot.turn.matchedUser)&&!snapshot.turn.pending.size&&!snapshot.turn.background.pending){
                  let turnSlice=snapshot.turn.text.slice(snapshot.turn.offset);
                  if(snapshot.turn.offset===0){
                    if(preYieldRaw&&turnSlice.startsWith(preYieldRaw))turnSlice=turnSlice.slice(preYieldRaw.length);
                    else if(preYieldText){
                      const cleaned=stripAcpMarkers(turnSlice,replyId);
                      if(cleaned.startsWith(preYieldText))turnSlice=cleaned.slice(preYieldText.length);
                    }
                  }
                  const tagless=extractTaglessBackgroundReply(turnSlice,replyId,preYieldText);
                  if(tagless&&tagless===lastTaglessReplay)stableTaglessPolls++;
                  else{lastTaglessReplay=tagless??'';stableTaglessPolls=tagless?1:0;}
                  if(tagless&&stableTaglessPolls>=2){
                    const updates=snapshot.turn.matchedUser?snapshot.turn.tools:snapshot.tools;
                    for(const update of updates)onNotif('session/update',{sessionId,update});
                    text+='\n';
                    onNotif('session/update',{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:`<duolawork-final:${replyId}>\n`+tagless}}});
                    replayedBackground=true;check();
                  }
                }
              }).catch(error=>{
                if(/method.*not.*found|unsupported|not implemented|-32601/i.test(String(error)))canLoad=false;
              }).finally(()=>{replay=undefined;loading=false;});
          },tickMs);
          active.wakeBackground=check;
          rpc.on('notification',check);rpc.once('closed',closed);check();
        });
        active.prompting = false;
        const bgSteer = active.steer;
        if (bgSteer) {
          active.steer = undefined;
          if (!active.cancelled) {
            bgSteer.accept();
            const bgRes = await bgSteer.promise.catch(() => undefined);
            if (bgRes) res = bgRes;
          } else {
            await bgSteer.promise.catch(() => {});
          }
        }
      }

      if (!active.cancelled && permissionDenied && (res?.stopReason === 'cancelled' || !text.trim())) {
        throw new Error('本轮操作未获批准，执行已结束');
      }
      if (active.cancelled || res?.stopReason === 'cancelled') {
        throw new Error('ACP 会话请求已取消');
      }
      const usage = parseAcpUsage(res?.usage);
      diagnostic('session/prompt', sessionId, res?.usage);

      let recovery: (ChatReply & { turn: AcpTurn }) | undefined;
      let completionState: TurnExecutionResult['completionState'];
      if (replyId) {
        const reply = readChatReply(text.slice(lastToolTextOffset), replyId);
        const canUseReply = !sawTool || (!pendingTools.size && res?.stopReason === 'end_turn');
        if (canUseReply && reply?.incomplete) {
          completionState = reply.needsUser ? 'needs_user' : 'incomplete';
        }
        text = canUseReply
          ? (reply?.text ?? (sawTool ? '' : text.replaceAll(`<duolawork-final:${replyId}>`, '')
            .replaceAll(`<duolawork-incomplete:${replyId}>`, ''))).trim()
          : '';
      }
      const tryRecovery = Boolean(replyId) && sawTool && settledTool && !pendingTools.size && !text &&
        !permissionDenied && ['end_turn', 'max_tokens', 'max_turn_requests'].includes(res?.stopReason ?? '') &&
        !input.hasChatDelivery?.();
      if (tryRecovery) {
        // Resume the persisted session in a sandbox without its original MCP servers.
        await rpc.stop();
        if (!active.cancelled) {
          onEvent?.({ kind: 'activity', phase: 'processing' });
          recovery = await this.recoverChatReply(input, sessionId, replyId, active).catch(() => undefined);
        }
        diagnostic(recovery ? 'reply_recovered' : 'reply_recovery_empty', sessionId, recovery?.turn.usage);
        if (active.cancelled) throw new Error('ACP 会话请求已取消');
        if (recovery?.incomplete) completionState = recovery.needsUser ? 'needs_user' : 'incomplete';
        if (recovery) text = recovery.text;
      }
      if (input.hasChatDelivery && !input.hasChatDelivery()) {
        const unfinished = !recovery && unfinishedAcpReplies.get(res?.stopReason ?? '');
        if (unfinished) throw new Error(unfinished);
        if (replyId && sawTool && !text) throw new Error(missingFinalChatReply);
      }
      if (replyId && text && (recovery || !liveStream.hasEmitted())) {
        onEvent?.({ kind: 'delta', text: (liveStream.hasEmitted() ? '\n\n' : '') + text });
      }
      if (!input.allowEmptyReply && !input.hasChatDelivery?.()) requireTurnReply(text);

      reusable = !tryRecovery;
      const turnId = recovery?.turn.turnId ?? res?.turnId;
      return {
        ...(completionState ? { completionState } : {}),
        bridgeMeta: {...input.bridgeMeta,duolaworkBackgroundReplay:replayedBackground},
        text: text.trim(),
        nativeSessionId: sessionId,
        nativeTurnId: turnId ? String(turnId) : null,
        ...(recovery ? { nativeTurns: 2 } : {}),
        ...(sessionReset ? { sessionReset: true } : {}),
        providerUsage: waitingBackground ? emptyUnobservableUsage() : recovery ? combineAcpUsage(usage, parseAcpUsage(recovery.turn.usage)) : usage
      };
    } finally {
      removeNotifications();
      this.activeClients.delete(input.attemptId);
      rpc.onRequest = undefined;
      if (reusable && !active.cancelled) this.idle.put(this.clientKey(input), client);
      else await rpc.stop();
      finish();
    }
  }

  public async reconcileAttempt(): Promise<ReconcileResult> {
    return { state: 'not_found' };
  }

  public async steerTurn(member: MemberRecord, attempt: DispatchAttemptRecord, text: string): Promise<SteerResult> {
    if (!supportsAcpRework(member)) return 'stop_and_send';
    const active = this.activeClients.get(attempt.id);
    if (!active?.prompting || active.cancelled || active.rpc.isClosed || active.steer) return 'queued';
    let accept!: () => void;
    const accepted = new Promise<'accepted'>(resolve => { accept = () => resolve('accepted'); });
    const pending = active.rpc.call('session/prompt', {
      sessionId: active.sessionId, prompt: [{ type: 'text', text }]
    }, Math.max(1000, active.deadline - Date.now() + 5000)) as Promise<AcpTurn>;
    pending.catch(() => {});
    const steerEntry = { promise: pending, accept };
    active.steer = steerEntry;
    const outcome = await Promise.race([
      accepted.then(() => ({ kind: 'accepted' as const })),
      pending.then(
        reply => ({ kind: 'reply' as const, reply }),
        error => ({ kind: 'error' as const, error })
      )
    ]);
    if (outcome.kind === 'accepted') return 'steered';
    if (active.steer === steerEntry) active.steer = undefined;
    if (outcome.kind === 'reply') {
      return outcome.reply?.stopReason === 'cancelled' ? 'delivery_unconfirmed' : 'steered';
    }
    return /(?:prompt|session|turn).*(?:not active|not running|already|in progress|ended)|no active/i.test((outcome.error as Error).message)
      ? 'queued' : 'delivery_unconfirmed';
  }

  public async abortTurn(_member: MemberRecord, attempt: DispatchAttemptRecord): Promise<boolean> {
    const active = this.activeClients.get(attempt.id);
    if (!active) return false;
    try {
      active.cancelled = true;
      active.wakeBackground?.();
      active.rpc.sendRaw({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: active.sessionId }
      });
      let timeout: NodeJS.Timeout | undefined;
      const finished = await Promise.race([
        active.finished.then(() => true),
        new Promise<false>(resolve => { timeout = setTimeout(() => resolve(false), 3500); })
      ]);
      clearTimeout(timeout);
      return finished || await active.rpc.stopConfirmed();
    } catch {
      return false;
    }
  }
}

function combineAcpUsage(first: ProviderUsageMetrics, second: ProviderUsageMetrics): ProviderUsageMetrics {
  const sum = (key: Exclude<keyof ProviderUsageMetrics, 'observable'>) => {
    const a = first[key], b = second[key];
    return a === null || b === null ? null : a + b;
  };
  return {
    observable: first.observable && second.observable,
    modelRequests: sum('modelRequests'),
    inputTokens: sum('inputTokens'),
    cachedInputTokens: sum('cachedInputTokens'),
    uncachedInputTokens: sum('uncachedInputTokens'),
    outputTokens: sum('outputTokens'),
    totalTokens: sum('totalTokens')
  };
}

export function parseAcpUsage(raw: unknown): ProviderUsageMetrics {
  if (!raw || typeof raw !== 'object') return emptyUnobservableUsage();
  const usage = raw as Record<string, unknown>;
  const counter = (...names: string[]) => names
    .map(name => usage[name]).find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const rawInput = counter('inputTokens', 'input_tokens');
  const rawOutput = counter('outputTokens', 'output_tokens');
  const read = counter('cachedReadTokens', 'cacheReadTokens', 'cache_read_tokens', 'cache_read_input_tokens');
  const cached = read ?? counter('cachedInputTokens', 'cached_input_tokens');
  const written = counter('cachedWriteTokens', 'cacheWriteTokens', 'cache_write_tokens', 'cache_creation_input_tokens');
  const thought = counter('thoughtTokens', 'thought_tokens', 'reasoningTokens', 'reasoning_tokens');
  const total = counter('totalTokens', 'total_tokens');
  if ([rawInput, rawOutput, cached, written, thought, total].every(value => value === undefined)) {
    return emptyUnobservableUsage();
  }
  const base = (rawInput ?? 0) + (rawOutput ?? 0);
  const addRead = cached !== undefined && (total === undefined
    ? read !== undefined : total >= base + cached);
  const addWrite = written !== undefined && (total === undefined
    ? read !== undefined || rawInput === undefined : total >= base + (addRead ? cached ?? 0 : 0) + written);
  const inputTokens = rawInput === undefined && cached === undefined && written === undefined ? null
    : (rawInput ?? 0) + (addRead || rawInput === undefined ? cached ?? 0 : 0) +
      (addWrite || rawInput === undefined ? written ?? 0 : 0);
  const addThought = thought !== undefined && (rawOutput === undefined ||
    (total !== undefined && total >= (inputTokens ?? 0) + rawOutput + thought));
  const outputTokens = rawOutput === undefined && thought === undefined ? null : (rawOutput ?? 0) + (addThought ? thought : 0);
  return {
    observable: true,
    modelRequests: counter('modelRequests', 'model_requests') ?? null,
    inputTokens,
    cachedInputTokens: cached ?? null,
    uncachedInputTokens: inputTokens === null ? null : Math.max(0, inputTokens - (cached ?? 0)),
    outputTokens,
    totalTokens: total ?? (inputTokens ?? 0) + (outputTokens ?? 0)
  };
}
