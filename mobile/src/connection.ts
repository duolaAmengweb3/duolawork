export interface WorkbenchProfile {
  id: string;
  name: string;
  address: string;
  lastConnectedAt?: string;
}

export type Health = { status: 'ok'; version: string; authRequired: boolean; buildId?: string };

function privateAddress(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.home.arpa')) return true;
  if (host.includes(':')) return /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || a === 127 || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

export function normalizeWorkbenchAddress(input: string) {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('请输入工作台地址');
  const explicitScheme = /^https?:\/\//i.test(trimmed);
  const authority = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!authority || /[\s\\/?#@]/.test(authority)) {
    throw new Error('请填写工作台根地址，地址中无需账号、路径或查询参数');
  }
  let url: URL;
  try { url = new URL(explicitScheme ? trimmed : 'https://' + authority); }
  catch { throw new Error('请输入工作台地址，例如 https://work.example.com'); }
  const local = privateAddress(url.hostname);
  if (!explicitScheme) {
    if (!local && !url.hostname.includes('.') && !url.hostname.startsWith('[')) {
      throw new Error('请输入完整的工作台域名或局域网地址');
    }
    // Reparse instead of changing URL.protocol so an explicit HTTPS default port is retained under HTTP.
    if (local) url = new URL('http://' + authority);
  }
  if (url.protocol === 'http:' && !local) throw new Error('公网工作台必须使用 HTTPS。HTTP 仅用于局域网。');
  return url.origin;
}

export function clientRequest(address: string, path: string, options: RequestInit = {}) {
  // All callers use fixed API paths. A redirect must never forward credentials.
  return fetch(address + path, { ...options, credentials: 'omit', redirect: 'error', cache: 'no-store' });
}

export async function pingWorkbench(address: string): Promise<Health> {
  let response: Response;
  try { response = await clientRequest(address, '/api/v2/health', { signal: AbortSignal.timeout(8_000) }); }
  catch { throw new Error('无法连接工作台。请检查地址、网络和 HTTPS 证书。'); }
  const health = await response.json().catch(() => null);
  if (!response.ok || health?.status !== 'ok' || typeof health.version !== 'string' || typeof health.authRequired !== 'boolean') {
    throw new Error('已连到服务器，但此地址没有返回可用的 DuolaWork 工作台。');
  }
  return health as Health;
}

export async function readSessionStatus(response: Response): Promise<boolean> {
  if (response.status === 401) return false;
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.authenticated !== 'boolean') {
    throw new Error('暂时无法验证工作台的登录状态，请重试。');
  }
  return data.authenticated;
}

export function normalizeLoginCode(input: string) {
  return input.replace(/[\s-]/g, '');
}

export async function signIn(address: string, method: 'password' | 'code', value: string, deviceName: string): Promise<string> {
  let response: Response;
  try {
    response = await clientRequest(address, method === 'code' ? '/api/v2/auth/magic-login' : '/api/v2/auth/login', {
      method: 'POST', signal: AbortSignal.timeout(12_000),
      headers: { 'Content-Type': 'application/json', 'X-DuolaWork-Client': 'mobile-app' },
      body: JSON.stringify({ [method]: method === 'code' ? normalizeLoginCode(value) : value, deviceName, tokenAuth: true })
    });
  } catch { throw new Error('登录请求未送达。请检查网络并确认工作台已升级到支持手机端的版本。'); }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || (method === 'code' ? '登录码无效或已过期' : '密码登录失败'));
  if (typeof data?.sessionToken !== 'string' || !data.sessionToken) throw new Error('请把工作台升级到支持手机端会话的版本。');
  return data.sessionToken;
}
