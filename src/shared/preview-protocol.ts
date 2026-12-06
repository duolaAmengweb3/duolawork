export type PreviewViewport = 'fit' | 'desktop' | 'mobile' | 'tablet' | 'iphone-se' | 'iphone-16' | 'pixel-9' | 'ipad-pro' | 'freeform';
export type PreviewTheme = 'system' | 'light' | 'dark';

export function normalizePreviewUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let input = value.trim();
  if (/^:\d{1,5}(?:[/?#]|$)/.test(input)) input = 'http://127.0.0.1' + input;
  if (!/^https?:\/\//i.test(input) || /[\s\u0000-\u001f\\]/.test(input)) return null;
  try {
    const raw = /^https?:\/\/([^/?#]+)/i.exec(input)?.[1];
    const url = new URL(input);
    if (url.username || url.password) return null;
    if (url.protocol === 'https:') return url.href;
    // Do not accept IPv4 alternate encodings that the URL parser rewrites to loopback.
    return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(raw ?? '') ? url.href : null;
  } catch {
    return null;
  }
}

export function previewIsLoopback(value: string) {
  try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname); }
  catch { return false; }
}

export function shareablePreviewUrl(value: unknown): string | null {
  const clean = normalizePreviewUrl(value);
  if (!clean) return null;
  const url = new URL(clean);
  for (const key of [...url.searchParams.keys()]) {
    if (/token|secret|pass|key|auth|code|sig|credential|session/i.test(key)) url.searchParams.delete(key);
  }
  if (/token|secret|pass|key|auth|code|sig|credential|session/i.test(url.hash)) url.hash = '';
  return url.href;
}

export type PreviewState = {
  tabs?: {id:string;title:string;url:string;profileId:string}[];
  activeTabId?:string;profileId?:string;profiles?:string[];recording?:boolean;tabId?:string;viewport?:PreviewViewport;viewportSpec?:{width:number;height:number};dialog?:{type:string;message:string};
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  errorCount: number;
  detached: boolean;
  error?: string;
};
