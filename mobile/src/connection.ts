import {
  normalizeLoginCode,
  normalizeWorkbenchAddress,
  parseMobilePairInput,
  type ParsedMobileConnectInput
} from '../../src/shared/mobile-pairing.js';

export { normalizeLoginCode, normalizeWorkbenchAddress, parseMobilePairInput, type ParsedMobileConnectInput };

export interface WorkbenchProfile {
  id: string;
  name: string;
  address: string;
  lastConnectedAt?: string;
}

export type Health = {
  status: 'ok';
  version: string;
  authRequired: boolean;
  buildId?: string;
  workbenchName?: string;
};

export function clientRequest(address: string, path: string, options: RequestInit = {}) {
  // All callers use fixed API paths. A redirect must never forward credentials.
  return fetch(address + path, { ...options, credentials: 'omit', redirect: 'error', cache: 'no-store' });
}

export async function pingWorkbench(address: string): Promise<Health> {
  let response: Response;
  try {
    response = await clientRequest(address, '/api/v2/health', { signal: AbortSignal.timeout(8_000) });
  } catch {
    throw new Error('无法连接工作台。请检查地址、网络和 HTTPS 证书。');
  }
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

export async function signIn(address: string, method: 'password' | 'code', value: string, deviceName: string): Promise<string> {
  let response: Response;
  try {
    response = await clientRequest(address, method === 'code' ? '/api/v2/auth/magic-login' : '/api/v2/auth/login', {
      method: 'POST',
      signal: AbortSignal.timeout(12_000),
      headers: { 'Content-Type': 'application/json', 'X-DuolaWork-Client': 'mobile-app' },
      body: JSON.stringify({ [method]: method === 'code' ? normalizeLoginCode(value) : value, deviceName, tokenAuth: true })
    });
  } catch {
    throw new Error('登录请求未送达。请检查网络并确认工作台已升级到支持手机端的版本。');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || (method === 'code' ? '登录码无效或已过期' : '密码登录失败'));
  if (typeof data?.sessionToken !== 'string' || !data.sessionToken) {
    throw new Error('请把工作台升级到支持手机端会话的版本。');
  }
  return data.sessionToken;
}
