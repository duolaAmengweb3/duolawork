import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { isCodexQuotaSupported, type DispatchAttemptRecord, type MemberRecord, type ProviderUsageMetrics } from '../../shared/types.js';
import { compareNodeVersionDesc } from '../db.js';
import { parseCodexRateLimitsQuota } from './codex-quota.js';
export { parseCodexRateLimitsQuota } from './codex-quota.js';
import { JsonRpcStdioClient } from './jsonrpc-stdio.js';
import { IdleRpcPool } from './idle-rpc-pool.js';
import { isPathInWorkspace } from '../workspace-policy.js';
import {
  emptyUnobservableUsage,
  redactSecrets,
  requireTurnReply,
  sanitizeToolSummary,
  type AgentDriver,
  type DynamicToolDefinition,
  type EnsuredSession,
  type GeneratedImage,
  type ReconcileResult,
  type SessionBindingInput,
  type SteerResult,
  type TurnDispatchInput,
  type TurnExecutionResult,
  progressOnOutput,
  type TurnStreamEvent
} from './types.js';

interface ActiveCodexTurn {
  rpc: JsonRpcStdioClient;
  threadId: string;
  turnId: string | null;
}

// on-request permits in-sandbox commands without host callbacks.
// Untrusted routes non-read commands through the host; manual edits use read-only
// sandboxing so the native file-change approval cannot be silently bypassed.
function codexPermissions(input: Pick<SessionBindingInput, 'permissionMode' | 'readOnly' | 'workspaceOnly'>) {
  const readOnly = input.readOnly || input.permissionMode === 'read_only';
  return {
    approvalPolicy: readOnly ? 'on-request' : input.permissionMode === 'approval_required' || input.permissionMode === 'auto_accept_edits' ? 'untrusted' : 'never',
    sandbox: readOnly || input.permissionMode === 'approval_required' ? 'read-only' : input.workspaceOnly || input.permissionMode === 'auto_accept_edits' ? 'workspace-write' : 'danger-full-access'
  };
}

export function buildEnrichedPath(existingPath = process.env.PATH || ''): string {
  const home = os.homedir();
  const candidates: string[] = [path.join(home, '.local', 'bin')];
  try {
    const nvmDir = path.join(home, '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmDir)) {
      const vers = fs
        .readdirSync(nvmDir)
        .filter((v) => v.startsWith('v'))
        .sort(compareNodeVersionDesc);
      for (const ver of vers) {
        candidates.push(path.join(nvmDir, ver, 'bin'));
      }
    }
  } catch {
    // ignore optional nvm scan
  }
  candidates.push('/opt/homebrew/bin', '/usr/local/bin');
  const parts = existingPath.split(path.delimiter).filter(Boolean);
  const merged: string[] = [];
  for (const p of [...candidates, ...parts]) {
    if (p && !merged.includes(p)) merged.push(p);
  }
  return merged.join(path.delimiter);
}

export function resolveLocalProxyEnv(): NodeJS.ProcessEnv {
  const enrichedPath = buildEnrichedPath(process.env.PATH || '');
  const existingNoProxy = String(process.env.NO_PROXY || process.env.no_proxy || '').trim();
  const loopbackBypass = ['127.0.0.1', 'localhost', '::1'];
  const mergedNoProxyParts = existingNoProxy
    ? existingNoProxy.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  for (const host of loopbackBypass) {
    if (!mergedNoProxyParts.includes(host)) mergedNoProxyParts.push(host);
  }
  const mergedNoProxy = mergedNoProxyParts.join(',');
  const hasExistingProxy = Boolean(
    process.env.HTTP_PROXY ||
      process.env.HTTPS_PROXY ||
      process.env.ALL_PROXY ||
      process.env.http_proxy ||
      process.env.https_proxy ||
      process.env.all_proxy
  );

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: enrichedPath,
    ...(hasExistingProxy ? { NO_PROXY: mergedNoProxy, no_proxy: mergedNoProxy } : {})
  };
  try {
    const cfgPath = path.join(os.homedir(), '.config', 'agent-hub', 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      const proxy = typeof cfg.browserProxyUrl === 'string' ? cfg.browserProxyUrl : '';
      if (proxy) {
        return {
          ...baseEnv,
          HTTP_PROXY: proxy,
          HTTPS_PROXY: proxy,
          ALL_PROXY: proxy,
          http_proxy: proxy,
          https_proxy: proxy,
          all_proxy: proxy,
          NO_PROXY: mergedNoProxy,
          no_proxy: mergedNoProxy
        };
      }
    }
  } catch {
    // ignore optional proxy config
  }
  return baseEnv;
}

export function toCodexWireToolName(logicalName: string): string {
  if (logicalName.startsWith('duolabase:')) {
    return 'hub_duolabase__' + logicalName.slice('duolabase:'.length).replace(/[^a-zA-Z0-9_-]/g, '_');
  }
  return 'hub_' + logicalName.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function fromCodexWireToolName(wireName: string, wireToLogical?: Map<string, string>): string {
  const mapped = wireToLogical?.get(wireName);
  if (mapped) return mapped;
  if (wireName.startsWith('hub_duolabase__')) {
    return 'duolabase:' + wireName.slice('hub_duolabase__'.length);
  }
  return wireName.startsWith('hub_') ? wireName.slice(4) : wireName;
}

function codexTools(tools: SessionBindingInput['dynamicTools']) {
  const byWireName = new Map<string, DynamicToolDefinition>();
  const ambiguous = new Set<string>();
  for (const tool of tools ?? []) {
    const name = toCodexWireToolName(tool.name);
    const previous = byWireName.get(name);
    if (!previous) byWireName.set(name, tool);
    else if (previous.name !== tool.name) ambiguous.add(name);
  }
  // Distinct logical tools that share a wire name cannot be routed safely.
  for (const name of ambiguous) byWireName.delete(name);
  return byWireName;
}

function toolsetSignature(tools: SessionBindingInput['dynamicTools']): string {
  const sorted = [...codexTools(tools).values()].sort((a, b) => a.name.localeCompare(b.name));
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

export class CodexAppServerDriver implements AgentDriver {
  public readonly kind = 'codex-app-server' as const;
  private readonly activeTurns = new Map<string, ActiveCodexTurn>();
  // Retain unmaterialized session RPC clients until their first turn completes!
  private readonly preparedSessionClients = new IdleRpcPool<{ rpc: JsonRpcStdioClient }>();

  private clientKey(input: SessionBindingInput, sessionId: string) {
    // Keep the RPC that owns this native session across managed private copies.
    // turn/start supplies each copy's cwd; the original workspace remains its identity.
    return JSON.stringify([input.member.id, this.resolveBinary(input.member), input.member.config.args,
      input.scopeKey, input.workspace?.root ?? input.cwd, Boolean(input.readOnly), Boolean(input.workspaceOnly),
      input.permissionMode ?? 'full_access', toolsetSignature(input.dynamicTools ?? []), sessionId]);
  }

  public async close(): Promise<void> {
    await Promise.allSettled([this.preparedSessionClients.close(),
      ...[...this.activeTurns.values()].map(({ rpc }) => rpc.stop())]);
  }

  private resolveBinary(member: MemberRecord): string {
    const configured = typeof member.config.command === 'string' ? member.config.command : '';
    if (configured && fs.existsSync(configured)) return configured;
    return path.join(os.homedir(), '.local', 'bin', 'codex');
  }

  private async openInitializedClient(member: MemberRecord, cwd: string, timeoutMs?: number): Promise<JsonRpcStdioClient> {
    const bin = this.resolveBinary(member);
    if (!fs.existsSync(bin)) {
      throw new Error(`未找到本机 Codex 可执行文件: ${bin}`);
    }
    fs.mkdirSync(cwd, { recursive: true });
    const rpc = new JsonRpcStdioClient({
      command: bin,
      args: ['app-server', '-c', 'features.api_key_model_discovery=false'],
      cwd,
      env: resolveLocalProxyEnv()
    });
    try {
      await rpc.call('initialize', {
        clientInfo: { name: 'duolawork-v2', version: '2.0.0' },
        capabilities: { experimentalApi: true }
      }, timeoutMs);
      rpc.sendRaw({ jsonrpc: '2.0', method: 'initialized', params: {} });
      return rpc;
    } catch (err) {
      await rpc.stop();
      throw err;
    }
  }

  public async getQuota(member: MemberRecord) {
    if (member.driverKind !== this.kind || !isCodexQuotaSupported(member)) return null;
    const meta = { memberId: member.id };
    const deadline = Date.now() + 16_000;
    let rpc: JsonRpcStdioClient | undefined;
    try {
      rpc = await this.openInitializedClient(member, os.tmpdir(), 4_000);
      const { account, requiresOpenaiAuth } = await rpc.call('account/read', { refreshToken: false }, 4_000);
      if (account?.type === 'apiKey' || (!account && requiresOpenaiAuth === false)) {
        return parseCodexRateLimitsQuota(null, { ...meta, accountType: 'apiKey' });
      }
      if (!account) return parseCodexRateLimitsQuota(null, { ...meta, error: 'auth_required' });
      const raw = await rpc.call('account/rateLimits/read', {}, Math.max(1, Math.min(12_000, deadline - Date.now())));
      return parseCodexRateLimitsQuota(raw, meta);
    } catch (error) {
      return parseCodexRateLimitsQuota(null, { ...meta, error: (error as Error).message });
    } finally {
      await rpc?.stop();
    }
  }

  public async listModels(member: MemberRecord) {
    const rpc = await this.openInitializedClient(member, os.tmpdir());
    try {
      const models: import('../../shared/types.js').RuntimeModel[] = [];
      let cursor: string | null = null;
      let defaultModel: string | undefined;
      const seen = new Set<string>();
      do {
        const page: {
          data: Array<{
            model: string;
            displayName: string;
            hidden: boolean;
            isDefault: boolean;
            supportedReasoningEfforts: Array<{ reasoningEffort: string }>;
            defaultReasoningEffort: string;
          }>;
          nextCursor?: string;
        } = await rpc.call('model/list', { cursor, limit: 100 }, 12000);
        for (const model of page.data ?? []) {
          if (model.hidden || !model.model) continue;
          models.push({
            id: model.model,
            label: model.displayName || model.model,
            efforts: (model.supportedReasoningEfforts ?? []).map(
              (e: { reasoningEffort: string }) => e.reasoningEffort
            ),
            defaultEffort: model.defaultReasoningEffort
          });
          if (model.isDefault) defaultModel = model.model;
        }
        cursor = page.nextCursor ?? null;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor && models.length < 500);
      return { models, defaultModel };
    } finally {
      await rpc.stop();
    }
  }

  public async checkHealth(member: MemberRecord): Promise<{ status: MemberRecord['status']; message: string }> {
    const bin = this.resolveBinary(member);
    if (!fs.existsSync(bin)) {
      return { status: 'offline', message: '未安装或未找到 codex CLI' };
    }
    let rpc: JsonRpcStdioClient | null = null;
    try {
      rpc = await this.openInitializedClient(member, os.tmpdir());
      const acct = await rpc.call('account/read', { refreshToken: false }, 15_000);
      if (!acct?.account && acct?.requiresOpenaiAuth !== false) {
        return { status: 'auth_required', message: 'Codex 尚未完成本机账号登录' };
      }
      const email = typeof acct?.account?.email === 'string' ? ` (${acct.account.email})` : '';
      return { status: 'ready', message: `本机 Codex 已连接${email}` };
    } catch (err) {
      return { status: 'offline', message: redactSecrets((err as Error).message) };
    } finally {
      await rpc?.stop();
    }
  }

  private async scopedConfig(rpc:JsonRpcStdioClient,input:SessionBindingInput) {
    if(!input.readOnly&&!input.workspaceOnly&&input.permissionMode!=='read_only')return {};
    // Native MCP servers can mutate remote state even with a read-only filesystem.
    // Disable them for this session; the host registers its bounded dynamic tools.
    const effective=await rpc.call('config/read',{includeLayers:false,cwd:input.cwd});
    const servers=effective?.config?.mcp_servers??{};
    const config:Record<string,unknown>={features:{apps:false},mcp_servers:Object.fromEntries(Object.keys(servers).map(name=>[name,{enabled:false}]))};
    return {config};
  }

  public async ensureSession(input: SessionBindingInput): Promise<EnsuredSession> {
    const dynamicTools = [...codexTools(input.dynamicTools)].map(([name, tool]) => ({ ...tool, name }));

    const codexToolset = toolsetSignature(input.dynamicTools ?? []);
    const bridgeMeta:Record<string,unknown> = { ...input.existingBridgeMeta, codexToolset };
    // Codex only registers dynamicTools on thread/start. Resume retains the original schema.
    const compatible = input.existingBridgeMeta?.codexToolset === codexToolset ||
      (!input.existingBridgeMeta?.codexToolset && dynamicTools.length === 0);
    if (typeof input.existingBridgeMeta?.codexForkFromSession === 'string' && compatible) {
      const rpc=await this.openInitializedClient(input.member,input.cwd);
      try {
        const forked=await rpc.call('thread/fork',{threadId:input.existingBridgeMeta.codexForkFromSession,
          ...(typeof input.existingBridgeMeta.codexForkLastTurnId==='string'?{lastTurnId:input.existingBridgeMeta.codexForkLastTurnId}:{}),
          cwd:input.cwd,excludeTurns:true,...codexPermissions(input),...await this.scopedConfig(rpc,input)});
        const id=String(forked?.thread?.id??'');
        if(!id||id===input.existingBridgeMeta.codexForkFromSession)throw new Error('执行端未创建独立分支会话');
        delete bridgeMeta.codexForkFromSession;delete bridgeMeta.codexForkLastTurnId;
        this.preparedSessionClients.put(this.clientKey(input,id),{rpc});
        return {nativeSessionId:id,resumed:true,bridgeMeta};
      } catch(error) {await rpc.stop();throw new Error('原生会话分叉失败：'+redactSecrets((error as Error).message));}
    }
    delete bridgeMeta.codexForkFromSession;delete bridgeMeta.codexForkLastTurnId;
    if (input.existingNativeSessionId && compatible) {
      const key = this.clientKey(input, input.existingNativeSessionId);
      const prepared = this.preparedSessionClients.take(key);
      if (prepared) {
        this.preparedSessionClients.put(key, prepared);
        return { nativeSessionId: input.existingNativeSessionId, resumed: true, bridgeMeta };
      }
      const rpc = await this.openInitializedClient(input.member, input.cwd);
      try {
        const resumed = await rpc.call('thread/resume', {
          threadId: input.existingNativeSessionId,
          cwd: input.cwd,
          excludeTurns: true,
          ...codexPermissions(input),...await this.scopedConfig(rpc,input)
        });
        const id = String(resumed?.thread?.id || input.existingNativeSessionId);
        this.preparedSessionClients.put(this.clientKey(input, id), { rpc });
        return { nativeSessionId: id, resumed: true, bridgeMeta };
      } catch {
        await rpc.stop();
      }
    }

    const rpc = await this.openInitializedClient(input.member, input.cwd);
    try {
      const created = await rpc.call('thread/start', {
        cwd: input.cwd,
        ...codexPermissions(input),...await this.scopedConfig(rpc,input),
        serviceName: 'duolawork-v2',
        ...(dynamicTools.length > 0 ? { dynamicTools } : {})
      });
      const id = String(created?.thread?.id || '');
      if (!id) throw new Error('Codex app-server 未返回 thread.id');
      this.preparedSessionClients.put(this.clientKey(input, id), { rpc });
      return { nativeSessionId: id, resumed: false, bridgeMeta };
    } catch (err) {
      await rpc.stop();
      throw err;
    }
  }

  public async runTurn(
    input: TurnDispatchInput,
    onEvent?: (ev: TurnStreamEvent) => void
  ): Promise<TurnExecutionResult> {
    const generatedImages = new Map<string, GeneratedImage>();
    const timeoutMs = input.timeoutMs ?? 10 * 60_000;
    const tools = codexTools(input.dynamicTools);
    const dynamicTools = [...tools].map(([name, tool]) => ({ ...tool, name }));

    let sessionId = input.nativeSessionId;
    let sessionReset = false;
    let rpc = this.preparedSessionClients.take(this.clientKey(input, sessionId))?.rpc;
    if (!rpc || rpc.isClosed) {
      rpc = await this.openInitializedClient(input.member, input.cwd);
      try {
        await rpc.call('thread/resume', {
          threadId: sessionId,
          cwd: input.cwd,
          excludeTurns: true,
          ...codexPermissions(input),...await this.scopedConfig(rpc,input)
        });
      } catch {
        const fresh = await rpc.call('thread/start', {
          cwd: input.cwd,
          ...codexPermissions(input),...await this.scopedConfig(rpc,input),
          serviceName: 'duolawork-v2',
          ...(dynamicTools.length > 0 ? { dynamicTools } : {})
        });
        sessionId = String(fresh?.thread?.id || sessionId);
        sessionReset = true;
      }
    }

    let reusable = false;
    let turnId: string | null = null;
    const finalChunks = new Map<string, string>();
    const progress = progressOnOutput(onEvent);
    let streamedDeltaText = '';
    let latestAgentText = '';
    let activeAgentItemId: string | null = null;
    const streamedAgentItemIds = new Set<string>();
    let emittedLiveDelta = false;
    let modelRequests = 0;
    let usageBaseline: Record<string, number> | null = null;
    let lastCumulative: Record<string, number> | null = null;
    let lastSingleUsage: Record<string, number> | null = null;

    const recordUsageSnapshot = (raw: any) => {
      if (!raw || typeof raw !== 'object') return;
      const totalObj = raw.total || raw.total_token_usage || raw;
      const lastObj = raw.last || raw.last_token_usage || null;
      if (lastObj && typeof lastObj.inputTokens === 'number') {
        modelRequests += 1;
        lastSingleUsage = lastObj;
      }
      if (totalObj && typeof totalObj.inputTokens === 'number') {
        if (!usageBaseline && typeof lastObj?.inputTokens === 'number') {
          usageBaseline = Object.fromEntries(Object.entries(totalObj).map(([field, amount]) =>
            [field, Number(amount) - Number(lastObj[field] ?? 0)]));
        }
        lastCumulative = Object.fromEntries(Object.entries(totalObj).map(([field, amount]) =>
          [field, Number(amount) - (usageBaseline?.[field] ?? 0)]));
      }
    };

    const fileChanges = new Map<string,string[]>();
    rpc.onRequest = async (method, params) => {
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(method)) {
        const kind = method.includes('commandExecution') ? 'command' : method.includes('fileChange') ? 'file_change' : 'permission';
        if (input.permissionMode === 'auto_accept_edits' && !input.readOnly && kind === 'file_change') {
          const files = fileChanges.get(params.itemId) ?? [];
          const candidates = [...files, ...(typeof params.grantRoot === 'string' ? [params.grantRoot] : [])];
          if (files.length && candidates.every(candidate=>isPathInWorkspace(input.cwd,candidate))) return {decision:'acceptForSession'};
        }
        const options = [
          { id: 'accept', label: '允许这一次', allow: true },
          { id: 'acceptForSession', label: '本次对话都允许', allow: true },
          { id: 'decline', label: '拒绝', allow: false }
        ];
        const choice = (input.permissionMode === 'approval_required' || input.permissionMode === 'auto_accept_edits') && !input.readOnly
          ? await input.onApproval?.({
            kind, title: kind === 'command' ? '执行命令' : kind === 'file_change' ? '修改文件' : '请求额外权限',
            summary: String(params.reason ?? ''),
            detail: kind === 'permission' ? JSON.stringify(params.permissions) : String(params.command ?? params.grantRoot ??
              (kind === 'file_change' ? fileChanges.get(params.itemId)?.join('\n') : params.cwd) ?? ''),
            options
          }) : 'decline';
        if (kind === 'permission') return {
          permissions: choice === 'accept' || choice === 'acceptForSession' ? params.permissions ?? {} : {},
          scope: choice === 'acceptForSession' ? 'session' : 'turn'
        };
        return { decision: options.some(option => option.id === choice) ? choice : 'cancel' };
      }
      if (method === 'execCommandApproval' || method === 'applyPatchApproval') return { decision: 'denied' };
      if (method === 'item/tool/call' && typeof params.tool === 'string' && params.tool.startsWith('hub_')) {
        const shortName = tools.get(params.tool)?.name;
        if (!shortName) {
          return { contentItems: [{ type: 'inputText', text: 'Tool not authorized in this turn' }], success: false };
        }
        const toolId = String(params.callId || params.id || `hub_${shortName}`);
        onEvent?.({
          kind: 'tool',
          toolId,
          toolName: shortName,
          toolSummary: summarizeCodexArgs(params.arguments),
          toolStatus: 'running'
        });
        if (!input.onToolCall) {
          onEvent?.({ kind: 'tool', toolId, toolName: shortName, toolStatus: 'error' });
          return { contentItems: [{ type: 'inputText', text: 'Tool handler unavailable' }], success: false };
        }
        try {
          const res = await input.onToolCall(shortName, params.arguments ?? {});
          onEvent?.({
            kind: 'tool',
            toolId,
            toolName: shortName,
            toolSummary: summarizeCodexArgs(params.arguments),
            toolStatus: 'done'
          });
          const image=res&&typeof res==='object'?(res as any).image:null;
          if(image?.mimeType==='image/png'&&typeof image.base64==='string'){
            const {image:_,...metadata}=res as any;
            return {contentItems:[{type:'inputText',text:JSON.stringify(metadata)},{type:'inputImage',imageUrl:'data:image/png;base64,'+image.base64}],success:true};
          }
          const serialized = typeof res === 'string' ? res : JSON.stringify(res);
          return { contentItems: [{ type: 'inputText', text: serialized }], success: true };
        } catch (err) {
          onEvent?.({ kind: 'tool', toolId, toolName: shortName, toolStatus: 'error' });
          return {
            contentItems: [{ type: 'inputText', text: redactSecrets((err as Error).message) }],
            success: false
          };
        }
      }
      return {};
    };

    try {
      const activeState: ActiveCodexTurn = { rpc, threadId: sessionId, turnId: null };
      this.activeTurns.set(input.attemptId, activeState);

      const buffered: Array<[string, Record<string, any>]> = [];
      let finishResolve!: () => void;
      let finishReject!: (err: Error) => void;
      const donePromise = new Promise<void>((res, rej) => {
        finishResolve = res;
        finishReject = rej;
      });

      const handleNotif = (method: string, params: Record<string, any>) => {
        if (params.threadId && params.threadId !== sessionId) return;
        if (!turnId) {
          buffered.push([method, params]);
          return;
        }
        if (params.turnId && params.turnId !== turnId) return;
        if (params.turn?.id && params.turn.id !== turnId) return;

        if (method.startsWith('item/reasoning/') || method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') progress();
        if (method === 'turn/started') {
          onEvent?.({ kind: 'started', nativeTurnId: turnId });
        }
        if (method === 'thread/tokenUsage/updated') {
          recordUsageSnapshot(params.tokenUsage || params.usage);
        }
        if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
          const itemId = typeof params.itemId === 'string' ? params.itemId : null;
          if (itemId && activeAgentItemId && itemId !== activeAgentItemId && emittedLiveDelta) {
            streamedDeltaText += '\n\n';
            onEvent?.({ kind: 'delta', text: '\n\n' });
          }
          if (itemId) {
            activeAgentItemId = itemId;
            streamedAgentItemIds.add(itemId);
          }
          emittedLiveDelta = true;
          streamedDeltaText += params.delta;
          onEvent?.({ kind: 'delta', text: params.delta });
        }
        if (params.item?.type === 'reasoning' && (method === 'item/started' || method === 'item/completed')) {
          onEvent?.({ kind: 'activity', phase: method === 'item/started' ? 'thinking' : 'processing' });
        }
        if (method === 'item/started' && params.item && params.item.type !== 'agentMessage' && params.item.type !== 'reasoning' && params.item.type !== 'userMessage') {
          if (params.item.type === 'fileChange' && Array.isArray(params.item.changes)) {
            fileChanges.set(String(params.item.id), params.item.changes.map((change:any)=>change.path).filter((value:any)=>typeof value==='string'));
          }
          const trace = extractCodexItemTrace(params.item, 'running');
          if (trace) onEvent?.(trace);
        }
        if (method === 'item/completed' && params.item) {
          if (params.item.type === 'imageGeneration' && params.item.status === 'completed') {
            const { id, result, savedPath } = params.item;
            generatedImages.set(id, { id, dataBase64: result, localPath: savedPath });
          }
          if (params.item.type === 'agentMessage') {
            const txt = String(params.item.text || '');
            if (txt) {
              latestAgentText = txt;
              const completedId = params.item.id ? String(params.item.id) : null;
              if (!completedId || !streamedAgentItemIds.has(completedId)) {
                const chunk = (emittedLiveDelta ? '\n\n' : '') + txt;
                emittedLiveDelta = true;
                if (completedId) {
                  activeAgentItemId = completedId;
                  streamedAgentItemIds.add(completedId);
                }
                onEvent?.({ kind: 'delta', text: chunk });
              }
            }
            if (params.item.phase === 'final_answer' && params.item.id && txt) {
              finalChunks.set(String(params.item.id), txt);
            }
          } else if (params.item.type !== 'reasoning' && params.item.type !== 'userMessage') {
            const st = params.item.status === 'failed' ? 'error' : 'done';
            const trace = extractCodexItemTrace(params.item, st);
            if (trace) onEvent?.(trace);
          }
        }
        if (method === 'turn/completed') {
          const st = params.turn?.status;
          if (st === 'failed' || st === 'interrupted') {
            finishReject(new Error(params.turn?.error?.message || `Codex turn ${st}`));
          } else {
            finishResolve();
          }
        }
      };

      rpc.on('notification', handleNotif);
      const onClosed = (err: Error) => finishReject(err);
      rpc.once('closed', onClosed);

      const timer = setTimeout(() => {
        finishReject(new Error('Codex 原生回合超时'));
      }, timeoutMs);

      try {
        const effectivePrompt =
          sessionReset && input.fallbackFullPrompt ? input.fallbackFullPrompt : input.prompt;
        const turnInputs: Array<Record<string, unknown>> = [{ type: 'text', text: effectivePrompt }];
        for (const img of input.images ?? []) {
          if (img.localPath) {
            turnInputs.push({ type: 'localImage', path: img.localPath });
          } else if (img.dataBase64 && img.mimeType) {
            turnInputs.push({ type: 'image', url: `data:${img.mimeType};base64,${img.dataBase64}` });
          }
        }
        const started = await rpc.call('turn/start', {
          threadId: sessionId,
          cwd: input.cwd,
          ...(input.permissionMode === 'read_only' || input.readOnly ? {
            approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalsReviewer: 'user'
          } : input.permissionMode === 'approval_required' || input.permissionMode === 'auto_accept_edits' ? {
            approvalPolicy: input.workspaceOnly ? 'on-request' : 'untrusted', approvalsReviewer: 'user',
            sandboxPolicy: input.permissionMode === 'approval_required' ? {type:'readOnly',networkAccess:false} : { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
          } : {}),
          ...(input.member.inference ? {model:input.member.inference.model,effort:input.member.inference.effort} : {}),
          input: turnInputs
        });
        turnId = String(started?.turn?.id || '');
        if (!turnId) throw new Error('Codex turn/start 未返回 turn.id');
        activeState.turnId = turnId;
        onEvent?.({ kind: 'dispatched_meta', nativeTurnId: turnId });

        for (const [m, p] of buffered) {
          handleNotif(m, p);
        }
        buffered.length = 0;

        await donePromise;
      } finally {
        clearTimeout(timer);
        rpc.off('notification', handleNotif);
        rpc.off('closed', onClosed);
      }

      const finalText =
        finalChunks.size > 0
          ? [...finalChunks.values()].join('\n\n').trim()
          : (latestAgentText || streamedDeltaText).trim();

      const images = [...generatedImages.values()];
      if (!input.allowEmptyReply) requireTurnReply(finalText, images);
      const usage = computeCodexUsage(modelRequests, lastCumulative, lastSingleUsage);
      reusable = true;
      return {
        text: finalText,
        ...(images.length ? { generatedImages: images } : {}),
        bridgeMeta: { ...input.bridgeMeta, codexToolset: toolsetSignature(input.dynamicTools ?? []) },
        nativeSessionId: sessionId,
        nativeTurnId: turnId,
        ...(sessionReset ? { sessionReset: true } : {}),
        providerUsage: usage
      };
    } finally {
      this.activeTurns.delete(input.attemptId);
      rpc.onRequest = undefined;
      if (reusable) this.preparedSessionClients.put(this.clientKey(input, sessionId), { rpc });
      else await rpc.stop();
    }
  }

  public async reconcileAttempt(
    member: MemberRecord,
    attempt: DispatchAttemptRecord
  ): Promise<ReconcileResult> {
    if (!attempt.nativeSessionId) {
      return { state: 'not_found' };
    }
    let rpc: JsonRpcStdioClient | null = null;
    try {
      rpc = await this.openInitializedClient(member, os.tmpdir());
      await rpc.call('thread/resume', {
        threadId: attempt.nativeSessionId,
        excludeTurns: true
      });
      const readRes = await rpc.call('thread/read', {
        threadId: attempt.nativeSessionId,
        includeTurns: true
      });
      const thread = readRes?.thread;
      if (thread?.status?.type === 'active' || thread?.status?.type === 'running') {
        return { state: 'still_running', nativeSessionId: attempt.nativeSessionId };
      }
      const turns: any[] = Array.isArray(thread?.turns) ? thread.turns : [];
      const matched = attempt.nativeTurnId
        ? turns.find((t) => t.id === attempt.nativeTurnId)
        : turns[turns.length - 1];
      if (!matched) {
        return { state: 'not_found' };
      }
      if (matched.status === 'failed' || matched.status === 'interrupted') {
        return {
          state: 'failed',
          nativeSessionId: attempt.nativeSessionId,
          nativeTurnId: matched.id,
          errorMessage: matched.error?.message || `Turn ${matched.status}`
        };
      }
      const items: any[] = Array.isArray(matched.items) ? matched.items : [];
      const agentTexts = items
        .filter((it) => it?.type === 'agentMessage' && typeof it.text === 'string')
        .map((it) => String(it.text).trim())
        .filter(Boolean);
      if (agentTexts.length > 0) {
        return {
          state: 'completed',
          text: agentTexts[agentTexts.length - 1],
          nativeSessionId: attempt.nativeSessionId,
          nativeTurnId: matched.id,
          providerUsage: emptyUnobservableUsage()
        };
      }
      return { state: 'not_found' };
    } catch {
      return { state: 'not_found' };
    } finally {
      await rpc?.stop();
    }
  }

  public async steerTurn(_member: MemberRecord, attempt: DispatchAttemptRecord, text: string, clientMessageId: string): Promise<SteerResult> {
    const active = this.activeTurns.get(attempt.id);
    if (!active?.turnId || active.rpc.isClosed) return 'queued';
    try {
      await active.rpc.call('turn/steer', {
        threadId: active.threadId, expectedTurnId: active.turnId, clientUserMessageId: clientMessageId,
        input: [{ type: 'text', text }]
      }, 5000);
      return 'steered';
    } catch (error) {
      return /no active turn|turn.*(?:not found|not active|already|mismatch|does not match)|expected turn/i.test((error as Error).message)
        ? 'queued' : 'delivery_unconfirmed';
    }
  }

  public async abortTurn(_member: MemberRecord, attempt: DispatchAttemptRecord): Promise<boolean> {
    const active = this.activeTurns.get(attempt.id);
    if (!active) return false;
    try {
      if (active.turnId) {
        await active.rpc.call(
          'turn/interrupt',
          { threadId: active.threadId, turnId: active.turnId },
          5000
        ).catch(() => {});
      }
      return await active.rpc.stopConfirmed();
    } catch {
      return false;
    }
  }
}

function summarizeCodexArgs(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const a = args as Record<string, unknown>;
  if (a.command !== undefined && a.command !== null) {
    return sanitizeToolSummary('command', a.command);
  }
  if (a.file_path !== undefined || a.path !== undefined) {
    return sanitizeToolSummary('file', a.file_path ?? a.path);
  }
  if (a.query !== undefined) {
    return sanitizeToolSummary('search', a.query);
  }
  const raw = a.title ?? a.artifactId;
  return raw ? sanitizeToolSummary('tool', raw) : undefined;
}

function extractCodexItemTrace(
  item: Record<string, any>,
  status: 'running' | 'done' | 'error'
): TurnStreamEvent | null {
  const kindType = String(item.type || '');
  if (!kindType) return null;
  const toolId = item.id ? String(item.id) : undefined;
  if (kindType === 'commandExecution') {
    const cmd = sanitizeToolSummary('command', item.command);
    return { kind: 'tool', toolId, toolName: '执行命令', toolSummary: cmd, toolStatus: status };
  }
  if (kindType === 'fileChange') {
    const firstFile = Array.isArray(item.changes) && item.changes[0]?.path ? String(item.changes[0].path) : item.path;
    const summary = sanitizeToolSummary('file', firstFile);
    return { kind: 'tool', toolId, toolName: '编辑文件', toolSummary: summary, toolStatus: status };
  }
  if (kindType === 'mcpToolCall') {
    const name = item.tool ? String(item.tool) : item.server ? String(item.server) : 'MCP 工具';
    const summary = summarizeCodexArgs(item.arguments);
    return { kind: 'tool', toolId, toolName: name, toolSummary: summary, toolStatus: status };
  }
  if (kindType === 'webSearch') {
    const q = sanitizeToolSummary('search', item.query);
    return { kind: 'tool', toolId, toolName: '联网检索', toolSummary: q, toolStatus: status };
  }
  return { kind: 'tool', toolId, toolName: kindType, toolStatus: status };
}

function computeCodexUsage(
  modelRequests: number,
  cumulative: Record<string, number> | null,
  single: Record<string, number> | null
): ProviderUsageMetrics {
  const src = cumulative || single;
  if (!src) return emptyUnobservableUsage();
  const input = Number(src.inputTokens ?? src.input_tokens ?? 0);
  const cached = Number(src.cachedInputTokens ?? src.cached_input_tokens ?? 0);
  const output = Number(src.outputTokens ?? src.output_tokens ?? 0);
  const total = Number(src.totalTokens ?? src.total_tokens ?? input + output);
  return {
    observable: true,
    modelRequests: modelRequests > 0 ? modelRequests : 1,
    inputTokens: input,
    cachedInputTokens: cached,
    uncachedInputTokens: Math.max(0, input - cached),
    outputTokens: output,
    totalTokens: total
  };
}
