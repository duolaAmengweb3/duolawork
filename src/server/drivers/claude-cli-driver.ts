import { createInterface } from 'node:readline';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  isExcludedClaudeVps,
  type DispatchAttemptRecord,
  type MemberRecord,
  type ProviderUsageMetrics
} from '../../shared/types.js';
import { buildEnrichedPath, resolveLocalProxyEnv } from './codex-driver.js';
import { ClaudeStreamClient } from './claude-stream.js';
import {
  emptyUnobservableUsage,
  redactSecrets,
  requireTurnReply,
  sanitizeToolSummary,
  type AgentDriver,
  type EnsuredSession,
  type ReconcileResult,
  type SessionBindingInput,
  type TurnDispatchInput,
  type TurnExecutionResult,
  progressOnOutput,
  type TurnStreamEvent
} from './types.js';

function execCliClosedStdin(
  bin: string,
  args: string[],
  timeoutMs: number
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: resolveLocalProxyEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout = (stdout + String(chunk)).slice(-16_000);
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8_000);
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function findLocalBinaryOnPath(name: string): string | null {
  const binName = process.platform === 'win32' ? `${name}.cmd` : name;
  for (const dir of buildEnrichedPath().split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        if (process.platform !== 'win32') {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      }
    } catch {
      // ignore unreadable/non-executable candidate
    }
  }
  return null;
}

interface SingleRunOutcome {
  ok: boolean;
  hadOutput: boolean;
  text: string;
  nativeSessionId: string;
  providerUsage: ProviderUsageMetrics;
  errorMessage?: string;
}

/**
 * Local T3-style Claude Code CLI driver:
 * - Drives local macOS `claude` CLI directly via `-p --output-format stream-json --verbose --include-partial-messages`.
 * - Each DuolaWork thread/task step owns its own fresh UUID session (`--session-id` / `--resume`),
 *   with ZERO binding or syncing to external IDE/CLI sessions.
 * - Strictly blocks protected VPS `ClaudeVPS` via `isExcludedClaudeVps`.
 */
export class ClaudeCliDriver implements AgentDriver {
  public readonly kind = 'claude-cli' as const;
  private readonly clients = new Map<string, ClaudeStreamClient>();
  private readonly activeClients = new Map<string, ClaudeStreamClient>();
  private readonly authFailureByMember = new Map<string, { message: string; at: number }>();
  private readonly liveVerifiedAtByMember = new Map<string, number>();

  public resolveBinary(member: MemberRecord): string | null {
    const configured = typeof member.config.command === 'string' ? member.config.command.trim() : '';
    if (configured && fs.existsSync(configured)) {
      return configured;
    }
    return findLocalBinaryOnPath('claude');
  }

  public async listModels(member: MemberRecord): Promise<import('../../shared/types.js').ModelCatalog> {
    const bin = this.resolveBinary(member);
    if (!bin) throw new Error('Claude CLI 未安装');
    const child = spawn(
      bin,
      [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence'
      ],
      { cwd: os.tmpdir(), env: resolveLocalProxyEnv(), stdio: ['pipe', 'pipe', 'ignore'] }
    );
    const lines = createInterface({ input: child.stdout });
    try {
      return await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('读取 Claude 模型超时')), 12000);
        child.once('close', () => {
          clearTimeout(timeout);
          reject(new Error('Claude 未返回模型列表'));
        });
        child.once('error', (e) => {
          clearTimeout(timeout);
          reject(e);
        });
        child.stdin.once('error', reject);
        lines.on('line', (line) => {
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            return;
          }
          if (msg.type !== 'control_response' || msg.response?.request_id !== 'models') return;
          clearTimeout(timeout);
          const catalog = msg.response?.response?.models;
          if (!Array.isArray(catalog)) return reject(new Error('Claude 暂时无法提供模型'));
          resolve({
            defaultModel: 'default',
            models: catalog.map((m) => ({
              id: m.value,
              label: m.displayName || m.value,
              efforts: m.supportsEffort ? (m.supportedEffortLevels ?? []) : []
            }))
          });
        });
        child.stdin.write(
          JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) +
            '\n'
        );
      });
    } finally {
      lines.close();
      child.kill();
    }
  }

  public async checkHealth(
    member: MemberRecord,
    options?: { deepProbe?: boolean }
  ): Promise<{ status: MemberRecord['status']; message: string }> {
    if (isExcludedClaudeVps(member)) {
      return { status: 'offline', message: '按所有者规则排除 VPS 订阅 Claude 实例' };
    }
    const cachedAuthErr = this.authFailureByMember.get(member.id);
    if (cachedAuthErr && (!options?.deepProbe || Date.now() - cachedAuthErr.at < 30_000)) {
      return { status: 'auth_required', message: cachedAuthErr.message };
    }
    const bin = this.resolveBinary(member);
    if (!bin) {
      return { status: 'offline', message: '未检测到本机 claude 可执行文件' };
    }
    try {
      const authRes = await execCliClosedStdin(bin, ['auth', 'status'], 8_000);
      const parsed = tryParseJsonObject(authRes.stdout);
      if (parsed?.loggedIn === false) {
        return { status: 'auth_required', message: '本机 Claude Code 尚未完成账号登录' };
      }
      if (options?.deepProbe) {
        const lastOk = this.liveVerifiedAtByMember.get(member.id) ?? 0;
        if (cachedAuthErr || Date.now() - lastOk > 10 * 60_000) {
          const probeOut = await execCliClosedStdin(
            bin,
            ['-p', 'OK', '--max-turns', '1', '--output-format', 'json', '--no-session-persistence'],
            15_000
          );
          const combined = `${probeOut.stdout}\n${probeOut.stderr}`;
          if (/OAuth token revoked|Failed to authenticate|Please log in again|api_error_status":401/i.test(combined)) {
            const msg = '本机 Claude Code 登录凭证已失效，请在终端执行 claude login 重新登录';
            this.authFailureByMember.set(member.id, { message: msg, at: Date.now() });
            return { status: 'auth_required', message: msg };
          }
          if (probeOut.timedOut) {
            return { status: 'offline', message: '本机 Claude Code 连通性探测超时' };
          }
          const probeJson = tryParseJsonObject(probeOut.stdout);
          if (probeOut.code !== 0 || probeJson?.is_error === true) {
            const errDetail = typeof probeJson?.result === 'string' ? probeJson.result : combined.trim().slice(0, 120);
            return { status: 'offline', message: redactSecrets(errDetail || '本机 Claude Code 探测返回异常') };
          }
          this.authFailureByMember.delete(member.id);
          this.liveVerifiedAtByMember.set(member.id, Date.now());
        }
      }
      if (parsed?.loggedIn === true) {
        const email = typeof parsed.email === 'string' && parsed.email ? ` (${parsed.email})` : '';
        return { status: 'ready', message: `本机 Claude Code 已就绪${email}` };
      }
      return { status: 'ready', message: '本机 Claude Code CLI 已就绪' };
    } catch (err: any) {
      const parsedErr = tryParseJsonObject(String(err?.stdout || ''));
      if (parsedErr?.loggedIn === false) {
        return { status: 'auth_required', message: '本机 Claude Code 尚未完成账号登录' };
      }
      return { status: 'offline', message: redactSecrets((err as Error).message) };
    }
  }

  public async ensureSession(input: SessionBindingInput): Promise<EnsuredSession> {
    if (isExcludedClaudeVps(input.member)) {
      throw new Error('按保护规则禁止连接被排除的 VPS Claude 实例');
    }
    const bin = this.resolveBinary(input.member);
    if (!bin) {
      throw new Error('未找到本机 Claude Code 可执行文件');
    }

    if (input.existingNativeSessionId && UUID_RE.test(input.existingNativeSessionId)) {
      const initialized =
        input.existingBridgeMeta?.claudeSessionInitialized !== undefined
          ? Boolean(input.existingBridgeMeta.claudeSessionInitialized)
          : true;
      return {
        nativeSessionId: input.existingNativeSessionId,
        resumed: initialized,
        bridgeMeta: { ...input.existingBridgeMeta, claudeSessionInitialized: initialized }
      };
    }

    const freshId = randomUUID();
    return {
      nativeSessionId: freshId,
      resumed: false,
      bridgeMeta: { claudeSessionInitialized: false }
    };
  }

  public async runTurn(input: TurnDispatchInput,onEvent?: (event: TurnStreamEvent) => void): Promise<TurnExecutionResult> {
    if (isExcludedClaudeVps(input.member)) throw new Error('按保护规则禁止连接被排除的 VPS Claude 实例');
    const binary = this.resolveBinary(input.member);
    if (!binary) throw new Error('未找到本机 Claude Code 可执行文件');
    fs.mkdirSync(input.cwd,{recursive:true});
    let sessionId=input.nativeSessionId;
    let sessionReset=false;
    const execute=async(resume:boolean,prompt:string)=>{
      const key=JSON.stringify([input.member.id,binary,input.scopeKey,input.cwd,sessionId,input.permissionMode,
        Boolean(input.readOnly),Boolean(input.workspaceOnly),input.member.inference,input.mcpServers]);
      let client=this.clients.get(key);
      if(!client||client.isClosed){
        client=new ClaudeStreamClient(binary,{...input,prompt},sessionId,resume);
        this.clients.set(key,client);
        client.onIdle=()=>{if(this.clients.get(key)===client)this.clients.delete(key);};
        const idle=[...this.clients].filter(([,entry])=>!entry.isRunning&&entry!==client);
        while(this.clients.size>6&&idle.length){const [id,entry]=idle.shift()!;this.clients.delete(id);void entry.stop();}
      }
      this.activeClients.set(input.attemptId,client);
      try{onEvent?.({kind:'started'});return await client.run({...input,prompt,nativeSessionId:sessionId},onEvent);}
      catch(error){await client.stop();this.clients.delete(key);throw error;}
      finally{this.activeClients.delete(input.attemptId);if(client.isClosed)this.clients.delete(key);}
    };
    let result;
    try{result=await execute(Boolean(input.bridgeMeta?.claudeSessionInitialized),input.prompt);}
    catch(error){
      if(input.bridgeMeta?.claudeSessionInitialized&&/no conversation found|session[^\n]*(?:not found|does not exist)/i.test((error as Error).message)){
        sessionId=randomUUID();sessionReset=true;result=await execute(false,input.fallbackFullPrompt||input.prompt);
      }else throw error;
    }
    if(!input.allowEmptyReply)requireTurnReply(result.text);
    this.liveVerifiedAtByMember.set(input.member.id,Date.now());this.authFailureByMember.delete(input.member.id);
    return{...result,nativeTurnId:input.attemptId,bridgeMeta:{claudeSessionInitialized:true},...(sessionReset?{sessionReset:true}:{})};
  }
  public async steerTurn(_member:MemberRecord,attempt:DispatchAttemptRecord,text:string,clientMessageId:string){
    return this.activeClients.get(attempt.id)?.steer(text,clientMessageId)??'stop_and_send';
  }
  public async reconcileAttempt():Promise<ReconcileResult>{return{state:'not_found'};}
  public async abortTurn(_member:MemberRecord,attempt:DispatchAttemptRecord):Promise<boolean>{
    const client=this.activeClients.get(attempt.id);return client?client.stop('本机 Claude Code 任务已取消'):false;
  }
  public async close(){await Promise.allSettled([...this.clients.values()].map(client=>client.stop()));this.clients.clear();}
}

function tryParseJsonObject(raw: string): Record<string, any> | null {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  try {
    const parsed = JSON.parse(txt);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : null;
  } catch {
    return null;
  }
}
