import {THREAD_ORCHESTRATION_NAMES,THREAD_READ_NAMES} from '../thread-tools.js';
import {DEBUG_TOOL_NAMES} from '../debug-tools.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { DEVELOPMENT_TOOL_NAMES } from '../development-tools.js';
import { SPACE_AND_DUOLABASE_TOOLS, SPACE_TOOL_NAMES, THREAD_TASK_TOOL_NAMES, redactSecrets,
  type DynamicToolDefinition, type McpHttpServerConfig } from './types.js';

type Invoke = (name: string, args: Record<string, unknown>) => Promise<unknown>;
type Lease = { attemptId: string; invoke?: Invoke };
type Route = {
  id: string;
  token: string;
  key: string;
  tools: Map<string, DynamicToolDefinition>;
  lease?: Lease;
  timer?: NodeJS.Timeout;
};

const externalTools = new Set(SPACE_AND_DUOLABASE_TOOLS.filter(tool => tool.name.startsWith('duolabase:')).map(tool => tool.name));
const wireName = (name: string) => name.replace(/^duolabase:/, 'duolabase__');

export class ScopedTurnMcp {
  private readonly routes = new Map<string, Route>();
  private readonly warm = new Map<string, Route>();
  private readonly attempts = new Map<string, Route>();
  private server?: http.Server;
  private ready?: Promise<number>;
  private stopped = false;

  constructor(private readonly idleMs = 120_000) {}

  async prepare(input: { attemptId: string; memberId: string; scopeKey: string; cwd: string;
    tools?: readonly DynamicToolDefinition[] }): Promise<McpHttpServerConfig | null> {
    const tools = (input.tools ?? []).filter(tool =>
      SPACE_TOOL_NAMES.has(tool.name) || THREAD_TASK_TOOL_NAMES.has(tool.name) || externalTools.has(tool.name) ||
      tool.name === 'user_secret_request' || tool.name === 'submit_plan' || tool.name.startsWith('preview_') || DEVELOPMENT_TOOL_NAMES.has(tool.name) || DEBUG_TOOL_NAMES.has(tool.name) || THREAD_ORCHESTRATION_NAMES.has(tool.name));
    if (!tools.length) return null;
    const port = await this.listen();
    const key = createHash('sha256').update(JSON.stringify([input.memberId, input.scopeKey, input.cwd, tools])).digest('hex');
    let route = this.attempts.get(input.attemptId);
    if (route && route.key !== key) throw new Error('当前回合的 MCP 工具作用域已变化');
    if (!route) {
      route = this.warm.get(key);
      if (!route || route.lease) {
        route = { id: randomBytes(18).toString('base64url'), token: randomBytes(32).toString('base64url'),
          key, tools: new Map(tools.map(tool => [wireName(tool.name), tool])) };
        this.routes.set(route.id, route);
        if (!this.warm.has(key)) this.warm.set(key, route);
      }
      route.lease = { attemptId: input.attemptId };
      this.attempts.set(input.attemptId, route);
      this.expire(route);
    }
    return { name: 'duolawork-space', url: `http://127.0.0.1:${port}/mcp/${route.id}`,
      headers: { Authorization: 'Bearer ' + route.token } };
  }

  activate(attemptId: string, invoke: Invoke) {
    const route = this.attempts.get(attemptId);
    if (!route?.lease) return;
    clearTimeout(route.timer);
    route.lease.invoke = invoke;
  }

  release(attemptId: string) {
    const route = this.attempts.get(attemptId);
    if (!route) return;
    this.attempts.delete(attemptId);
    route.lease = undefined;
    this.expire(route);
  }

  private expire(route: Route) {
    clearTimeout(route.timer);
    route.timer = setTimeout(() => {
      if (route.lease) this.attempts.delete(route.lease.attemptId);
      this.routes.delete(route.id);
      if (this.warm.get(route.key) === route) this.warm.delete(route.key);
    }, this.idleMs);
    route.timer.unref();
  }

  private listen(): Promise<number> {
    if (this.stopped) return Promise.reject(new Error('MCP 服务已停止'));
    return this.ready ??= new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handle(req, res).catch(() => {
          if (!res.headersSent) res.statusCode = 400;
          res.end();
        });
      });
      this.server = server;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });
  }

  close() {
    this.stopped = true;
    for (const route of this.routes.values()) clearTimeout(route.timer);
    this.routes.clear();
    this.warm.clear();
    this.attempts.clear();
    this.server?.close();
    this.server?.closeAllConnections();
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const id = /^\/mcp\/([a-zA-Z0-9_-]+)$/.exec(req.url ?? '')?.[1];
    const route = id ? this.routes.get(id) : undefined;
    const header = Buffer.from(req.headers.authorization ?? '');
    const auth = Buffer.from('Bearer ' + (route?.token ?? ''));
    if (!route || header.length !== auth.length || !timingSafeEqual(header, auth)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }

    // Capture authority before reading the body. An in-flight request cannot
    // inherit the next turn's lease while waiting for the remainder of its body.
    const lease = route.lease;
    const invoke = lease?.invoke;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 36 * 1024 * 1024) { res.writeHead(413).end(); return; }
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const respond = async (msg: any) => {
      if (msg.id === undefined || String(msg.method).startsWith('notifications/')) return null;
      const base = { jsonrpc: '2.0', id: msg.id };
      if (process.env.DUOLAWORK_ACP_DIAGNOSTICS === '1' &&
          (msg.method === 'initialize' || msg.method === 'tools/list')) {
        console.info('[duolawork/mcp]', msg.method, { attemptId: lease?.attemptId });
      }
      if (msg.method === 'initialize') return { ...base, result: {
        protocolVersion: String(msg.params?.protocolVersion || '2024-11-05'),
        capabilities: { tools: {} }, serverInfo: { name: 'duolawork-space', version: '2.0.0' }
      } };
      if (msg.method === 'ping') return { ...base, result: {} };
      if (msg.method === 'tools/list') return { ...base, result: {
        tools: [...route.tools].map(([name, tool]) => ({ name, description: tool.description, inputSchema: tool.inputSchema,
          ...(name === 'submit_plan' || THREAD_READ_NAMES.has(name) ? {annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}} : {}) }))
      } };
      if (msg.method !== 'tools/call') return { ...base, error: { code: -32601, message: 'Method not found' } };
      const tool = route.tools.get(msg.params?.name);
      try {
        if (!tool || !invoke || route.lease !== lease) throw new Error('工具未授权或原回合已结束');
        const out = await invoke(tool.name, msg.params?.arguments ?? {});
        if (process.env.DUOLAWORK_ACP_DIAGNOSTICS === '1' && THREAD_TASK_TOOL_NAMES.has(tool.name)) {
          console.info('[duolawork/mcp] tools/call', { attemptId: lease.attemptId, tool: tool.name });
        }
        const image=out&&typeof out==='object'?(out as any).image:null;
        if(image?.mimeType==='image/png'&&typeof image.base64==='string'){
          const {image:_,...metadata}=out as any;
          return {...base,result:{content:[{type:'text',text:JSON.stringify(metadata)},{type:'image',mimeType:'image/png',data:image.base64}]}};
        }
        return { ...base, result: { content: [{ type: 'text', text: JSON.stringify(out ?? null) }] } };
      } catch (error) {
        return { ...base, result: { isError: true, content: [{ type: 'text', text: redactSecrets((error as Error).message) }] } };
      }
    };
    const result = Array.isArray(payload) ? (await Promise.all(payload.map(respond))).filter(Boolean) : await respond(payload);
    if (!result || (Array.isArray(result) && !result.length)) { res.writeHead(202).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  }
}
