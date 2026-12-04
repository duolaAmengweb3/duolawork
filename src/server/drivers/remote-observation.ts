import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { acceptsRemoteObserver, type MemberRecord, type RemoteObserverConfig } from '../../shared/types.js';
import { stopProcessGroup } from './process-stop.js';
import { emptyUnobservableUsage, progressOnOutput, redactSecrets, type TurnDispatchInput, type TurnExecutionResult, type TurnStreamEvent } from './types.js';

const settings = JSON.stringify({
  agentMode: '', toolPermission: 'strict', allowNonWorkspaceAccess: false, disableSlashCommands: true,
  permissions: {
    allow: [], ask: [],
    deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']
  }
});

export function parseRemoteObserver(value: unknown): RemoteObserverConfig | null {
  if (!value || typeof value !== 'object') return null;
  const { sshHost, command } = value as Partial<RemoteObserverConfig>;
  if (typeof sshHost !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(sshHost)
      || typeof command !== 'string' || (!/^\/[a-zA-Z0-9_./-]+$/.test(command) || !command.endsWith('/agy'))) return null;
  return { sshHost, command };
}

export function remoteObservationConfig(member: MemberRecord) {
  return acceptsRemoteObserver(member) ? parseRemoteObserver(member.config.remoteObserver) : null;
}

type ObservationEvent = {
  event?: string;
  init?: { permission_mode?: string };
  result?: { status?: string; response?: string; conversation_id?: string; error?: string; usage?: Record<string, number> };
};

export class RemoteObservation {
  private readonly active = new Map<string, ChildProcessWithoutNullStreams>();

  public async run(input: TurnDispatchInput, onEvent?: (event: TurnStreamEvent) => void): Promise<TurnExecutionResult> {
    const config = remoteObservationConfig(input.member);
    if ((!input.readOnly && !input.workspaceOnly) || !config) throw new Error('远端成员尚未配置只读巡检连接');
    const timeoutSeconds = Math.ceil(Math.min(input.timeoutMs ?? 600_000, 30 * 60_000) / 1000);
    // The prompt travels over stdin. The remote shell evaluates only this fixed launcher.
    const setup = 'umask 077; dir=$(mktemp -d /tmp/duolawork-review.XXXXXXXX) || exit; cd "$dir" || exit; ' +
      `trap 'rmdir "$dir" 2>/dev/null || true' EXIT; timeout ${timeoutSeconds}s ${config.command} ` +
      `--sandbox --disable-slash-commands --settings '${settings}' --input-format stream-json --output-format stream-json`;
    const child = spawn('/usr/bin/ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
      '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', config.sshHost, setup], { detached: true });
    this.active.set(input.attemptId, child);
    const reader = readline.createInterface({ input: child.stdout });
    let restricted = false;
    let diagnostics = '';
    let receipt: ObservationEvent['result'];
    const progress = progressOnOutput(onEvent);
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-2000); });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.stdin.once('error', reject);
        child.once('close', code => {
          if (code === 0 && restricted) resolve();
          else reject(new Error(redactSecrets(receipt?.error || diagnostics.trim() || `远端巡检连接退出 (${code ?? '已停止'})`)));
        });
        reader.on('line', line => {
          let message: ObservationEvent;
          try { message = JSON.parse(line); } catch { return; }
          if (message.event === 'init') {
            if (message.init?.permission_mode !== 'strict') {
              reject(new Error('远端执行端未启用严格工具权限'));
              return;
            }
            restricted = true;
            onEvent?.({ kind: 'started' });
          } else if (message.event === 'step_update') progress();
          else if (message.event === 'result') receipt = message.result;
        });
        const prompt = (input.workspaceOnly ? '根据已提供的原稿和反馈直接输出修订结果，不使用工具。'
          : '请直接给出核对结论。以下输入已经包含可用证据。无需调用工具、编写计划或生成文件。') + '\n\n' + input.prompt;
        child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
      });
      if (receipt?.status !== 'SUCCESS' || !receipt.response?.trim()) {
        throw new Error(redactSecrets(receipt?.error || '远端巡检未返回验收结论'));
      }
      const usage = receipt.usage;
      return {
        text: receipt.response.trim(), nativeSessionId: receipt.conversation_id || input.nativeSessionId, nativeTurnId: null,
        providerUsage: usage ? {
          ...emptyUnobservableUsage(), observable: true, inputTokens: usage.input_tokens ?? null,
          outputTokens: usage.output_tokens ?? null,
          cachedInputTokens: usage.cache_read_tokens ?? null, totalTokens: usage.total_tokens ?? null
        } : emptyUnobservableUsage()
      };
    } finally {
      reader.close();
      this.active.delete(input.attemptId);
      if (child.exitCode === null && child.signalCode === null) await stopProcessGroup(child);
    }
  }

  public async abort(attemptId: string): Promise<boolean> {
    const child = this.active.get(attemptId);
    if (!child) return false;
    return stopProcessGroup(child);
  }
}
