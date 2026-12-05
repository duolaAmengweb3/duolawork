export type ParsedMobileConnectInput =
  | { kind: 'pair'; address: string; code: string; name?: string; lan?: string }
  | { kind: 'address'; address: string };

export function isPrivateWorkbenchHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.home.arpa')) {
    return true;
  }
  if (host.includes(':')) {
    return /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
  }
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  );
}

export function normalizeWorkbenchAddress(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('请输入工作台地址');
  const explicitScheme = /^https?:\/\//i.test(trimmed);
  const authority = trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!authority || /[\s\\/?#@]/.test(authority)) {
    throw new Error('请填写工作台根地址，地址中无需账号、路径或查询参数');
  }
  let url: URL;
  try {
    url = new URL(explicitScheme ? trimmed : 'https://' + authority);
  } catch {
    throw new Error('请输入工作台地址，例如 https://work.example.com');
  }
  const local = isPrivateWorkbenchHost(url.hostname);
  if (!explicitScheme) {
    if (!local && !url.hostname.includes('.') && !url.hostname.startsWith('[')) {
      throw new Error('请输入完整的工作台域名或局域网地址');
    }
    // Reparse instead of changing URL.protocol so an explicit HTTPS default port is retained under HTTP.
    if (local) url = new URL('http://' + authority);
  }
  if (url.protocol === 'http:' && !local) {
    throw new Error('公网工作台必须使用 HTTPS。HTTP 仅用于局域网。');
  }
  return url.origin;
}

export function normalizeLoginCode(input: string): string {
  return input.replace(/[\s-]/g, '');
}

export function buildMobilePairUrl(input: { server: string; code: string; name?: string; lan?: string }): string {
  const server = normalizeWorkbenchAddress(input.server);
  const code = normalizeLoginCode(input.code);
  if (!/^[A-Za-z0-9]{4,32}$/.test(code)) {
    throw new Error('一次性登录码格式无效');
  }
  const params = new URLSearchParams({ server, code });
  if (input.lan && input.lan.trim()) {
    try {
      const normalizedLan = normalizeWorkbenchAddress(input.lan);
      const lanHost = new URL(normalizedLan).hostname;
      if (isPrivateWorkbenchHost(lanHost) && normalizedLan !== server) {
        params.set('lan', normalizedLan);
      }
    } catch {
      // Ignore invalid optional LAN hint.
    }
  }
  const name = String(input.name ?? '').trim().slice(0, 70);
  if (name) params.set('name', name);
  return `duolawork://connect?${params.toString()}`;
}

export function parseMobilePairInput(raw: string): ParsedMobileConnectInput {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('请输入工作台网址或配对链接');
  }
  if (/^duolawork:/i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error('配对链接格式无效，请在电脑端重新生成二维码');
    }
    const route = (url.hostname || url.pathname.replace(/^\/+/, '')).toLowerCase();
    if (route !== 'connect') {
      throw new Error('不支持的配对链接类型，请使用 DuolaWork 连接二维码');
    }
    const serverRaw = url.searchParams.get('server') ?? '';
    const address = normalizeWorkbenchAddress(serverRaw);
    const code = normalizeLoginCode(url.searchParams.get('code') ?? '');
    if (!/^[A-Za-z0-9]{4,32}$/.test(code)) {
      throw new Error('配对链接缺少有效登录码，请在电脑端重新生成');
    }
    let lan: string | undefined;
    const lanRaw = url.searchParams.get('lan') ?? '';
    if (lanRaw.trim()) {
      try {
        const candidateLan = normalizeWorkbenchAddress(lanRaw);
        const lanHost = new URL(candidateLan).hostname;
        if (isPrivateWorkbenchHost(lanHost) && candidateLan !== address) {
          lan = candidateLan;
        }
      } catch {
        // Ignore malformed optional LAN fallback.
      }
    }
    const name = url.searchParams.get('name')?.trim().slice(0, 70) || undefined;
    return {
      kind: 'pair',
      address,
      code,
      ...(name ? { name } : {}),
      ...(lan ? { lan } : {})
    };
  }
  return { kind: 'address', address: normalizeWorkbenchAddress(trimmed) };
}
