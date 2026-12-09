import { useWorkbenchMedia } from './lib/mobile-runtime.js';
import { detectPreviewKind } from '../shared/file-format.js';
import React, { useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  File,
  FileText,
  Folder,
  FolderPlus,
  Image as ImageIcon,
  Info,
  Lightbulb,
  Link2,
  Maximize2,
  ShieldAlert,
  X
} from 'lucide-react';
import { useI18n } from './lib/i18n.js';

export function copyText(text: string): void {
  const fb = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  };
  if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).catch(fb);
  else fb();
}

export interface MarkdownHeadingItem {
  id: string;
  level: number;
  text: string;
}

export function extractMarkdownHeadings(text: string): MarkdownHeadingItem[] {
  const raw = String(text || '').replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const out: MarkdownHeadingItem[] = [];
  let i = 0;
  // Skip YAML frontmatter if present
  if (lines[0]?.trim() === '---') {
    let end = -1;
    for (let j = 1; j < Math.min(lines.length, 40); j++) {
      if (lines[j].trim() === '---') {
        end = j;
        break;
      }
    }
    if (end > 0) i = end + 1;
  }
  let inFence = false;
  let idx = 0;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,4})\s+(.+)$/);
    if (m) {
      const cleanTitle = m[2]
        .trim()
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\s+#+\s*$/, '');
      if (cleanTitle) {
        out.push({ id: `md-h-${idx++}`, level: m[1].length, text: cleanTitle });
      }
    }
  }
  return out;
}

const CODE_TOKEN_RE =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|package|func|struct|defer|range|go|chan|fn|impl|pub|mut|trait|match|use|mod|return|async|await|import|export|from|default|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|class|extends|interface|type|enum|true|false|null|undefined|def|elif|pass|with|as|in|not|and|or|None|True|False|SELECT|FROM|WHERE|JOIN|ORDER|GROUP|BY|INSERT|INTO|UPDATE|DELETE|CREATE|TABLE|VALUES|SET|LIMIT)\b|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]{2,}\b)/g;

export function highlightCodeLine(code: string): React.ReactNode {
  if (code.length > 18000) return code;
  const parts: React.ReactNode[] = [];
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  CODE_TOKEN_RE.lastIndex = 0;
  while ((m = CODE_TOKEN_RE.exec(code)) !== null) {
    if (m.index > last) parts.push(code.slice(last, m.index));
    const tok = m[0];
    let cls = 'dw-tok-kw';
    if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('#')) cls = 'dw-tok-cmt';
    else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) cls = 'dw-tok-str';
    else if (/^\d/.test(tok)) cls = 'dw-tok-num';
    else if (/^[A-Z][a-z]/.test(tok)) cls = 'dw-tok-type';
    parts.push(
      <span key={k++} className={cls}>
        {tok}
      </span>
    );
    last = m.index + tok.length;
  }
  if (last < code.length) parts.push(code.slice(last));
  return parts.length > 0 ? parts : code;
}

function CodeBlockCard({
  lang,
  code
}: {
  lang: string;
  code: string;
}): React.JSX.Element {
  const { L } = useI18n();
  const [copied, setCopied] = useState(false);
  const handleCopy = () => { copyText(code); setCopied(true); setTimeout(() => setCopied(false), 1800); };
  return (
    <div className="dw-code-block">
      <div className="dw-code-header">
        <span className="dw-code-lang">{lang || 'code'}</span>
        <button type="button" className="dw-code-copy" onClick={handleCopy} title={L('复制代码', 'Copy code')}>
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
        </button>
      </div>
      <pre className="coss-scroll">
        <code>{highlightCodeLine(code)}</code>
      </pre>
    </div>
  );
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));
}

function parseTableAlignments(sepLine: string): Array<'left' | 'center' | 'right'> {
  return splitTableRow(sepLine).map((c) => {
    const s = c.trim();
    if (s.startsWith(':') && s.endsWith(':')) return 'center';
    if (s.endsWith(':')) return 'right';
    return 'left';
  });
}

const CALLOUT_META: Record<string, { cls: string; zh: string; en: string; Icon: React.ComponentType<{ size?: number }> }> = {
  NOTE: { cls: 'is-note', zh: '说明', en: 'Note', Icon: Info },
  TIP: { cls: 'is-tip', zh: '建议', en: 'Tip', Icon: Lightbulb },
  IMPORTANT: { cls: 'is-important', zh: '重要', en: 'Important', Icon: AlertCircle },
  WARNING: { cls: 'is-warning', zh: '注意', en: 'Warning', Icon: AlertTriangle },
  CAUTION: { cls: 'is-caution', zh: '警示', en: 'Caution', Icon: ShieldAlert }
};

export interface MarkdownImageActions {
  onSaveToSpace?: (src: string, alt: string) => Promise<'saved' | 'already' | 'error'>;
  onOpenInSpace?: (fileId: string) => void;
  onDownloadLocal?: (src: string, alt: string) => void;
}

export interface MarkdownSpaceItemRef {
  kind: 'document' | 'file' | 'link';
  id: string;
  title: string;
  folderPath?: string;
  previewKind?: string;
  url?: string;
}

export interface MarkdownSpaceFolderRef {
  id: string;
  title: string;
  path: string;
}

export interface MarkdownSpaceResolver {
  threadId?: string;
  hasWorkspace?: boolean;
  workspacePath?: string | null;
  items: MarkdownSpaceItemRef[];
  folders: MarkdownSpaceFolderRef[];
  onOpenItem: (item: MarkdownSpaceItemRef) => void;
  onOpenFolder: (folderId: string) => void;
  onOpenWorkspaceFile?: (filePath: string, label: string, previewKind: string) => void;
  onQuoteLocalFile?: (ref: { path: string; label: string; lineRange?: string }) => void;
  onRevealLocalFile?: (filePath: string) => void;
}

type ResolvedSpaceTarget =
  | { type: 'item'; item: MarkdownSpaceItemRef }
  | { type: 'folder'; folder: MarkdownSpaceFolderRef };

function normalizeRefPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/^资料\//, '')
    .replace(/\/+$/, '');
}

function resolveSpaceRef(
  rawToken: string,
  resolver?: MarkdownSpaceResolver
): ResolvedSpaceTarget | null {
  if (!resolver) return null;
  const trimmed = rawToken.trim();
  if (!trimmed || trimmed.length > 220) return null;
  const explicitlyFolder = trimmed.endsWith('/');
  const norm = normalizeRefPath(trimmed);
  if (!norm) return null;
  const lower = norm.toLowerCase();

  // 1. Folder match first if token explicitly ends with `/`
  if (explicitlyFolder) {
    const byPath = resolver.folders.find((f) => normalizeRefPath(f.path).toLowerCase() === lower);
    if (byPath) return { type: 'folder', folder: byPath };
    const byTitle = resolver.folders.find((f) => f.title.trim().toLowerCase() === lower);
    if (byTitle) return { type: 'folder', folder: byTitle };
    return null;
  }

  // 2. Match explicit item ID (`art_...`, `fil_...`, `lnk_...`)
  if (/^(?:art|fil|lnk)_[a-zA-Z0-9_-]{6,}$/.test(norm)) {
    const byId = resolver.items.find((it) => it.id === norm);
    if (byId) return { type: 'item', item: byId };
  }

  // 3. Exact full path match (`folderPath/title`)
  for (const it of resolver.items) {
    const fullPath = it.folderPath ? `${normalizeRefPath(it.folderPath)}/${it.title}` : it.title;
    if (fullPath.toLowerCase() === lower) {
      return { type: 'item', item: it };
    }
  }

  // 4. Exact title match (or basename match when path prefix differs, e.g. moved out of subfolder)
  const baseName = norm.includes('/') ? norm.slice(norm.lastIndexOf('/') + 1).toLowerCase() : lower;
  for (const it of resolver.items) {
    if (it.title.trim().toLowerCase() === lower) {
      return { type: 'item', item: it };
    }
  }
  if (baseName !== lower && baseName.length >= 3) {
    for (const it of resolver.items) {
      if (it.title.trim().toLowerCase() === baseName) {
        return { type: 'item', item: it };
      }
    }
  }

  // 5. Match document title without `.md` extension (avoid short generic words)
  if (lower.length >= 4) {
    for (const it of resolver.items) {
      const noExt = it.title.trim().toLowerCase().replace(/\.md$/i, '');
      if (noExt.length >= 4 && noExt === lower) {
        return { type: 'item', item: it };
      }
    }
  }

  // 6. Match folder by path or title
  const fldByPath = resolver.folders.find((f) => normalizeRefPath(f.path).toLowerCase() === lower);
  if (fldByPath) return { type: 'folder', folder: fldByPath };
  if (lower.length >= 2) {
    const fldByTitle = resolver.folders.find((f) => f.title.trim().toLowerCase() === lower);
    if (fldByTitle) return { type: 'folder', folder: fldByTitle };
  }

  return null;
}

function SpaceRefChip({
  target,
  displayText,
  resolver
}: {
  target: ResolvedSpaceTarget;
  displayText: string;
  resolver: MarkdownSpaceResolver;
}): React.JSX.Element {
  const { L } = useI18n();
  if (target.type === 'folder') {
    return (
      <button
        type="button"
        className="dw-space-ref-chip is-folder"
        data-space-ref-folder={target.folder.id}
        onClick={() => resolver.onOpenFolder(target.folder.id)}
        title={L(`点击在右侧文档管理打开文件夹「${target.folder.path}」`, `Open folder "${target.folder.path}" in Files & Folders`)}
      >
        <Folder size={12} />
        <span>{displayText}</span>
      </button>
    );
  }
  const it = target.item;
  const Icon =
    it.kind === 'document'
      ? FileText
      : it.kind === 'link'
        ? Link2
        : it.previewKind === 'image'
          ? ImageIcon
          : File;
  return (
    <button
      type="button"
      className="dw-space-ref-chip"
      data-space-ref-item={`${it.kind}:${it.id}`}
      onClick={() => resolver.onOpenItem(it)}
      title={L(`点击在右侧协作空间直接打开「${it.title}」`, `Open "${it.title}" in Collaboration Space`)}
    >
      <Icon size={12} />
      <span>{displayText}</span>
    </button>
  );
}

function extractSpaceFileId(src: string): string | null {
  const m = src.trim().match(/^\/api\/v2\/space\/files\/([^?#]+)/);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

function parseFileHref(raw: string): { cleanPath: string; previewKind: string; lineRange?: string } | null {
  const s = raw.trim();
  if (!s || s.startsWith('#') || s.startsWith('/api/v2/') || /^(?:https?|mailto|tel|javascript|vbscript|data):/i.test(s)) return null;
  let p = s;
  if (/^file:\/\//i.test(s)) {
    const u = s.replace(/^file:\/\/(?:localhost)?/i, '');
    try { p = decodeURIComponent(u); } catch { p = u; }
    p = p.replace(/^\/([A-Za-z]:)/, '$1');
  }
  const anchor = p.match(/(?:#(L\d+(?:-L?\d+)?)|:(\d+(?::\d+)?))$/);
  const cleanPath = p.replace(/(?:#.*|:\d+(?::\d+)?)$/, '').trim();
  if (!cleanPath || cleanPath.startsWith('//') || !(/^(?:\/|\.\.?\/|[A-Za-z]:[/\\])/.test(cleanPath) || /\.[a-z0-9]{1,10}$/i.test(cleanPath))) return null;
  const fileName = cleanPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
  return fileName ? { cleanPath, previewKind: detectPreviewKind(fileName, '') || 'binary', lineRange: anchor?.[1] || anchor?.[2] } : null;
}

function isInsideWorkspace(cleanPath: string, workspacePath?: string | null): boolean {
  if (!workspacePath) return false;
  const norm = (v: string) => v.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\/private\/(var|tmp)(?=\/)/, '/$1');
  const target = norm(cleanPath);
  if (!/^(?:\/|[A-Za-z]:\/)/.test(target)) return !target.split('/').includes('..');
  const root = norm(workspacePath);
  return Boolean(root) && (target === root || target.startsWith(root + '/'));
}

function LocalFileRefChip({ parsed, label, canPreview, resolver }: {
  parsed: { cleanPath: string; previewKind: string; lineRange?: string };
  label: string;
  canPreview: boolean;
  resolver?: MarkdownSpaceResolver;
}) {
  const { L } = useI18n();
  const [copied, setCopied] = useState(false);
  const Icon = parsed.previewKind === 'text' ? FileText : File;
  const fullRef = parsed.lineRange ? `${parsed.cleanPath}#${parsed.lineRange}` : parsed.cleanPath;
  const copy = () => { copyText(parsed.cleanPath); setCopied(true); setTimeout(() => setCopied(false), 1400); };
  const isAbs = /^(?:\/|[A-Za-z]:[/\\])/.test(parsed.cleanPath);
  const cpT = L('复制路径', 'Copy path'), qtT = L('引用进对话', 'Quote to chat'), rvT = L('在访达中显示', 'Reveal in Finder');
  return (
    <span className="dw-local-file-chip">
      <button type="button" className="dw-space-ref-chip"
        {...(canPreview ? { 'data-workspace-file': parsed.cleanPath } : { 'data-local-file': parsed.cleanPath })}
        title={fullRef}
        onClick={() => canPreview ? resolver!.onOpenWorkspaceFile!(parsed.cleanPath, label, parsed.previewKind) : copy()}>
        <Icon size={12} /><span>{label}</span>
      </button>
      <button type="button" className="dw-local-file-act" title={cpT} aria-label={cpT} onClick={copy}>
        {copied ? <Check size={11} /> : <Copy size={11} />}
      </button>
      {resolver?.onQuoteLocalFile && <button type="button" className="dw-local-file-act" title={qtT} aria-label={qtT}
        onClick={() => resolver.onQuoteLocalFile!({ path: parsed.cleanPath, label, lineRange: parsed.lineRange })}>
        <Link2 size={11} />
      </button>}
      {isAbs && resolver?.onRevealLocalFile && <button type="button" className="dw-local-file-act" title={rvT} aria-label={rvT}
        onClick={() => resolver.onRevealLocalFile!(parsed.cleanPath)}>
        <Folder size={11} />
      </button>}
    </span>
  );
}

export function triggerMediaDownload(src: string, label: string, onDownloadLocal?: (src: string, name: string) => void): void {
  if (onDownloadLocal) { onDownloadLocal(src, label); return; }
  const href = src.startsWith('/api/v2/')
    ? `${src}${src.includes('?') ? '&' : '?'}download=1`
    : `/api/v2/media/download?url=${encodeURIComponent(src)}${label ? `&name=${encodeURIComponent(label)}` : ''}`;
  const a = document.createElement('a');
  a.href = href;
  a.download = label || 'file';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function ChatMediaItem({
  src,
  kind = 'image',
  alt,
  actions,
  onOpen
}: {
  src: string;
  kind?: 'image' | 'video' | 'audio';
  alt: string;
  actions?: MarkdownImageActions;
  onOpen?: () => void;
}): React.JSX.Element {
  const { L } = useI18n();
  const displaySource = useWorkbenchMedia(src);
  const spaceFileId = kind === 'image' ? extractSpaceFileId(src) : null;
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>(
    spaceFileId ? 'saved' : 'idle'
  );
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const label = alt.trim() && alt.trim() !== src ? alt.trim() : '';

  const handleSave = async () => {
    if (spaceFileId && actions?.onOpenInSpace) {
      actions.onOpenInSpace(spaceFileId);
      return;
    }
    if (!actions?.onSaveToSpace || saveState === 'saving') return;
    setSaveState('saving');
    try {
      const res = await actions.onSaveToSpace(src, label);
      setSaveState(res === 'error' ? 'error' : 'saved');
    } catch {
      setSaveState('error');
    }
  };

  const actionBtns = (sz: number, showOpen?: boolean) => (
    <>
      {kind === 'image' && actions && (actions.onSaveToSpace || (spaceFileId && actions.onOpenInSpace)) && (
        <button type="button" onClick={() => void handleSave()} disabled={saveState === 'saving'}
          className={`dw-chat-img-btn ${saveState === 'saved' && !spaceFileId ? 'is-saved' : ''}`}
          title={spaceFileId ? L('在右侧协作空间中打开', 'Open in Collaboration Space') : L('保存到当前对话右侧协作空间', 'Save to Collaboration Space')}>
          {spaceFileId ? <><ExternalLink size={sz} /><span>{L('在资料区查看', 'Open in Space')}</span></>
            : saveState === 'saved' ? <><Check size={sz} /><span>{L('已存入资料区', 'Saved to Space')}</span></>
            : <><FolderPlus size={sz} /><span>{saveState === 'saving' ? L('保存中…', 'Saving…') : saveState === 'error' ? L('重试存入', 'Retry Save') : L('保存到资料区', 'Save to Space')}</span></>}
        </button>
      )}
      {showOpen && kind !== 'image' && onOpen && (
        <button type="button" onClick={onOpen} className="dw-chat-img-btn"><ExternalLink size={sz} /><span>{L('打开', 'Open')}</span></button>
      )}
      <button type="button" onClick={() => triggerMediaDownload(src, label || kind, actions?.onDownloadLocal)} className="dw-chat-img-btn" title={L('下载到本地', 'Download locally')}>
        <Download size={sz} /><span>{kind === 'image' ? L('保存到本地', 'Save Local') : L('下载', 'Save')}</span>
      </button>
    </>
  );

  return (
    <>
      <span className={`dw-chat-image-card${kind === 'image' ? '' : ' dw-chat-media-card'}`} data-testid={`chat-${kind}-card`}>
        {kind === 'video' ? (
          <video src={displaySource} controls playsInline preload="metadata" className="dw-chat-video" />
        ) : kind === 'audio' ? (
          <audio src={displaySource} controls preload="metadata" className="dw-chat-audio" />
        ) : (
          <button type="button" className="dw-chat-image-stage" onClick={() => setLightboxOpen(true)} aria-label={L(`查看大图：${label || '图片'}`, `View image: ${label || 'image'}`)} title={L('点击查看大图', 'Click to expand')}>
            <img src={displaySource} alt={label || L('图片', 'Image')} loading="lazy" />
            <span className="dw-chat-image-zoom" aria-hidden="true"><Maximize2 size={12} /></span>
          </button>
        )}
        {(kind !== 'image' || actions || label) && (
          <span className="dw-chat-image-bar">
            {label && <span className="dw-chat-image-caption" title={label}>{label}</span>}
            <span className="dw-chat-image-actions">{actionBtns(11, true)}</span>
          </span>
        )}
      </span>

      {lightboxOpen && kind === 'image' && (
        <div
          className="dw-image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={L('大图预览', 'Image preview')}
          onClick={() => setLightboxOpen(false)}
        >
          <div className="dw-image-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="dw-image-lightbox-close" onClick={() => setLightboxOpen(false)} aria-label={L('关闭大图预览', 'Close image preview')}>
              <X size={18} />
            </button>
            <img src={displaySource} alt={label || L('大图预览', 'Image preview')} />
            <div className="dw-image-lightbox-bar">
              {label && <span>{label}</span>}
              <div className="dw-chat-image-actions">{actionBtns(12)}</div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function renderResolvedHref(
  rawHref: string,
  label: string,
  isImgToken: boolean,
  key: string,
  resolver?: MarkdownSpaceResolver,
  actions?: MarkdownImageActions
): React.ReactNode | null {
  const href = rawHref.trim();
  const spaceId = extractSpaceFileId(href);
  const allowedMediaUrl = /^https?:\/\/|^\/api\/v2\/(?:space\/files|chat-images)\/|^data:image\/(?:png|jpe?g|webp|gif|svg\+xml);base64,/i.test(href);
  const parsed = !spaceId && !allowedMediaUrl ? parseFileHref(href) : null;
  const matchedTarget: ResolvedSpaceTarget | null = spaceId
    ? (() => { const it = resolver?.items.find((x) => x.kind === 'file' && x.id === spaceId); return it ? { type: 'item', item: it } : null; })()
    : parsed ? resolveSpaceRef(parsed.cleanPath, resolver) : null;
  const spaceItem = matchedTarget?.type === 'item' && matchedTarget.item.kind === 'file' ? matchedTarget.item : undefined;
  const canReadWs = Boolean(resolver?.threadId && resolver.hasWorkspace && parsed && isInsideWorkspace(parsed.cleanPath, resolver.workspacePath));
  const src = spaceId ? href : spaceItem ? `/api/v2/space/files/${encodeURIComponent(spaceItem.id)}`
    : parsed && canReadWs ? `/api/v2/threads/${encodeURIComponent(resolver!.threadId!)}/workspace-file?path=${encodeURIComponent(parsed.cleanPath)}`
    : allowedMediaUrl ? href : '';
  const kind = spaceItem?.previewKind || (spaceId ? detectPreviewKind(label, '') : parsed?.previewKind) || (isImgToken ? 'image' : '');

  if ((kind === 'video' || kind === 'audio') && src) {
    const onOpen = spaceItem && resolver ? () => resolver.onOpenItem(spaceItem)
      : spaceId && actions?.onOpenInSpace ? () => actions.onOpenInSpace!(spaceId)
      : parsed && canReadWs && resolver?.onOpenWorkspaceFile ? () => resolver.onOpenWorkspaceFile!(parsed.cleanPath, label, kind) : undefined;
    return <ChatMediaItem key={key} src={src} kind={kind} alt={label} onOpen={onOpen} actions={actions} />;
  }
  if (isImgToken || (kind === 'image' && src)) {
    return src ? <ChatMediaItem key={key} src={src} alt={label} actions={actions} /> : null;
  }
  if (matchedTarget && resolver) {
    return <SpaceRefChip key={key} target={matchedTarget} displayText={label} resolver={resolver} />;
  }
  if (/^(?:https?:\/\/|\/api\/v2\/)/i.test(href)) {
    return <a key={key} href={href} target="_blank" rel="noreferrer">{label}</a>;
  }
  if (parsed && !isImgToken) {
    return <LocalFileRefChip key={key} parsed={parsed} label={label} canPreview={Boolean(canReadWs && resolver?.onOpenWorkspaceFile)} resolver={resolver} />;
  }
  return null;
}

const filenamePatterns = new WeakMap<MarkdownSpaceResolver, RegExp>();
function filenamePattern(resolver: MarkdownSpaceResolver) {
    const cached = filenamePatterns.get(resolver);
    if (cached) return cached;
    const names = resolver.items.map(it => it.title).filter(name => /\.[a-z0-9]{1,12}$/i.test(name));
    if (!names.length) return null;
    const byLength = [...new Set(names)].sort((a,b) => b.length - a.length);
    const options = byLength.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const pattern = new RegExp('(?<![\\w./-])(?:' + options + ')(?![\\w/-]|\\.[a-z0-9])', 'gi');
    filenamePatterns.set(resolver,pattern);
    return pattern;
}

function renderInline(
  text: string,
  keyPrefix: string,
  imageActions?: MarkdownImageActions,
  spaceResolver?: MarkdownSpaceResolver,
  depth = 0
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const tokenRegex =
    /(`[^`]+`|~~[^~]+~~|\*\*[^*]+\*\*|\*[^*]+\*|!\[([^\]]*)\]\(([^\s)]+)\)|\[([^\]]+)\]\((file:\/\/[^\n)]+|[^\s)]+)\)|《([^《》\n]{2,140})》|「([^「」\n]{2,140})」|(https?:\/\/[^\s<>()[\]"'，。；、！？）】》]+))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let part = 0;

  const appendPlain = (plain: string) => {
    if (!spaceResolver) { out.push(plain); return; }
    const pattern = filenamePattern(spaceResolver);
    if (!pattern) { out.push(plain); return; }
    let from = 0;
    for (const match of plain.matchAll(pattern)) {
      const exact = spaceResolver.items.filter(it => it.title.toLowerCase() === match[0].toLowerCase());
      if (exact.length !== 1) continue;
      out.push(plain.slice(from,match.index), <SpaceRefChip key={keyPrefix + '-file-' + part++} target={{type:'item', item:exact[0]}} displayText={match[0]} resolver={spaceResolver} />);
      from = match.index + match[0].length;
    }
    out.push(plain.slice(from));
  };
  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendPlain(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      const inner = token.slice(1, -1);
      const resolved = resolveSpaceRef(inner, spaceResolver);
      if (resolved && spaceResolver) {
        out.push(<SpaceRefChip key={`${keyPrefix}-sr-${part++}`} target={resolved} displayText={inner} resolver={spaceResolver} />);
      } else {
        out.push(<code key={`${keyPrefix}-c-${part++}`}>{inner}</code>);
      }
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      const inner = token.slice(2, -2);
      out.push(
        <del key={`${keyPrefix}-d-${part++}`}>
          {depth < 2
            ? renderInline(inner, `${keyPrefix}-di-${part}`, imageActions, spaceResolver, depth + 1)
            : inner}
        </del>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const inner = token.slice(2, -2);
      out.push(
        <strong key={`${keyPrefix}-b-${part++}`}>
          {depth < 2
            ? renderInline(inner, `${keyPrefix}-bi-${part}`, imageActions, spaceResolver, depth + 1)
            : inner}
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      out.push(<em key={`${keyPrefix}-i-${part++}`}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('![') && match[3]) {
      out.push(renderResolvedHref(match[3], match[2] || '', true, `${keyPrefix}-m-${part++}`, spaceResolver, imageActions) ?? token);
    } else if (match[4] && match[5]) {
      out.push(renderResolvedHref(match[5], match[4], false, `${keyPrefix}-l-${part++}`, spaceResolver, imageActions) ?? token);
    } else if (match[6] || match[7]) {
      const quoted = (match[6] || match[7] || '').trim();
      const resolved = resolveSpaceRef(quoted, spaceResolver);
      if (resolved && spaceResolver) {
        out.push(<SpaceRefChip key={`${keyPrefix}-qr-${part++}`} target={resolved} displayText={quoted} resolver={spaceResolver} />);
      } else {
        out.push(token);
      }
    } else if (match[8]) {
      const cleanedUrl = match[8].replace(/[.,;:!?)]+$/, '');
      const trailing = match[8].slice(cleanedUrl.length);
      out.push(
        <a
          key={`${keyPrefix}-u-${part++}`}
          href={cleanedUrl}
          target="_blank"
          rel="noreferrer"
          className="dw-bare-link"
        >
          {cleanedUrl}
        </a>
      );
      if (trailing) out.push(trailing);
    } else {
      out.push(token);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    appendPlain(text.slice(lastIndex));
  }
  return out.length > 0 ? out : [text];
}

const listMarker = /^([ \t]*)(?:[-*+•▪]|(\d+)\.)[ \t]+(.*)$/;

type MarkdownList = {
  indent: number;
  start?: number;
  items: Array<{ text: string; checked?: boolean; lists: MarkdownList[] }>;
};

function readMarkdownLists(lines: string[], index: number) {
  const lists: MarkdownList[] = [];
  const levels: MarkdownList[] = [];
  while (index < lines.length) {
    const marker = lines[index].match(listMarker);
    if (!marker) {
      if (!lines[index].trim() && listMarker.test(lines[index + 1] ?? '')) {
        index++;
        continue;
      }
      break;
    }

    const indent = marker[1].replaceAll('\t', '    ').length;
    const ordered = marker[2] !== undefined;
    while (levels.length && indent < levels.at(-1)!.indent) levels.pop();
    let list = levels.at(-1);
    const nest = list && indent > list.indent && levels.length < 4;
    if (!list || nest || ordered !== (list.start !== undefined)) {
      const listIndent = !nest && list ? levels.pop()!.indent : indent;
      const siblings = levels.at(-1)?.items.at(-1)?.lists ?? lists;
      const number = Number(marker[2]);
      list = { indent: listIndent, start: ordered ? (Number.isSafeInteger(number) ? number : 1) : undefined, items: [] };
      siblings.push(list);
      levels.push(list);
    }

    const task = !ordered ? marker[3].match(/^\[([ xX])\]\s+(.*)$/) : null;
    list.items.push({
      text: task ? task[2] : marker[3],
      checked: task ? task[1].toLowerCase() === 'x' : undefined,
      lists: []
    });
    index++;
  }
  return { lists, next: index };
}

function renderMarkdownList(list: MarkdownList, key: string, renderText: (text: string, key: string) => React.ReactNode): React.JSX.Element {
  const items = list.items.map((item, index) => {
    const itemKey = `${key}-${index}`;
    const label = renderText(item.text, itemKey);
    return (
      <li key={itemKey} className={item.checked === undefined ? undefined : `dw-md-check-item${item.checked ? ' is-checked' : ''}`}>
        {item.checked === undefined ? label : (
          <span className="dw-md-check-label">
            <span className={`dw-md-check-box${item.checked ? ' is-checked' : ''}`} aria-hidden="true">
              {item.checked && <Check size={10} />}
            </span>
            <span>{label}</span>
          </span>
        )}
        {item.lists.map((child, childIndex) => renderMarkdownList(child, `${itemKey}-${childIndex}`, renderText))}
      </li>
    );
  });
  return list.start !== undefined
    ? <ol key={key} start={list.start === 1 ? undefined : list.start}>{items}</ol>
    : <ul key={key} className={list.items.some(item => item.checked !== undefined) ? 'dw-md-checklist' : undefined}>{items}</ul>;
}

export function MarkdownView({
  text,
  className = '',
  imageActions,
  spaceResolver
}: {
  text: string;
  className?: string;
  imageActions?: MarkdownImageActions;
  spaceResolver?: MarkdownSpaceResolver;
}): React.JSX.Element {
  const { locale, L } = useI18n();
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let key = 0;
  let headingIdx = 0;

  // Optional YAML frontmatter block at very top of document
  if (lines[0]?.trim() === '---') {
    let fmEnd = -1;
    for (let j = 1; j < Math.min(lines.length, 40); j++) {
      if (lines[j].trim() === '---') {
        fmEnd = j;
        break;
      }
    }
    if (fmEnd > 1) {
      const metaEntries: Array<[string, string]> = [];
      for (let j = 1; j < fmEnd; j++) {
        const kv = lines[j].match(/^([A-Za-z0-9_\-\u4e00-\u9fa5]+)\s*:\s*(.+)$/);
        if (kv) {
          metaEntries.push([kv[1].trim(), kv[2].trim().replace(/^['"]|['"]$/g, '')]);
        }
      }
      if (metaEntries.length > 0) {
        blocks.push(
          <div key={`blk-${key++}`} className="dw-md-frontmatter">
            {metaEntries.map(([k, v], idx) => (
              <span key={idx} className="dw-md-fm-chip">
                <b>{k}</b>
                <span>{v}</span>
              </span>
            ))}
          </div>
        );
        i = fmEnd + 1;
      }
    }
  }

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block (with optional language & copy button)
    const fenceMatch = line.trimStart().match(/^```([a-zA-Z0-9_+-]*)/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1; // skip closing ```
      blocks.push(<CodeBlockCard key={`blk-${key++}`} lang={lang} code={codeLines.join('\n')} />);
      continue;
    }

    const standalone = line.trim().match(/^(!?)\[([^\]]*)\]\(([^\s)]+)\)$/);
    if (standalone) {
      const isImgToken = standalone[1] === '!';
      const k = key++;
      const rendered = renderResolvedHref(standalone[3], standalone[2] || '', isImgToken, `blk-${k}`, spaceResolver, imageActions);
      if (isImgToken || (React.isValidElement(rendered) && rendered.type === ChatMediaItem)) {
        blocks.push(rendered ?? <p key={`blk-${k}`}>{standalone[2] || L('图片', 'Image')}{L('（图片地址无法在此打开）', ' (image URL cannot be opened here)')}</p>);
        i += 1;
        continue;
      }
      key--;
    }

    // GFM Pipe Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const tblKey = key++;
      blocks.push(
        <div key={`blk-${tblKey}`} className="dw-md-table-wrap coss-scroll">
          <table className="dw-md-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci} style={{ textAlign: alignments[ci] || 'left' }}>
                    {renderInline(h, `th-${tblKey}-${ci}`, imageActions, spaceResolver)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci} style={{ textAlign: alignments[ci] || 'left' }}>
                      {renderInline(row[ci] ?? '', `td-${tblKey}-${ri}-${ci}`, imageActions, spaceResolver)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|===+|\*\*\*+)\s*$/.test(line)) {
      blocks.push(<hr key={`blk-${key++}`} />);
      i += 1;
      continue;
    }

    // Headings (with stable TOC anchor IDs for h1-h4)
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawHeading = headingMatch[2].trim().replace(/\s+#+\s*$/, '');
      const body = renderInline(rawHeading, `h-${key}`, imageActions, spaceResolver);
      const anchorId = level <= 4 ? `md-h-${headingIdx++}` : undefined;
      blocks.push(
        React.createElement('h' + level, { key: 'blk-' + key++, id: anchorId }, body)
      );
      i += 1;
      continue;
    }

    // Blockquote & GitHub/Obsidian Callouts (> [!NOTE], > [!TIP], > [!WARNING], > [!IMPORTANT], > [!CAUTION])
    if (line.trimStart().startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith('>')) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const calloutMatch = qLines[0]?.trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      const blkId = key++;
      if (calloutMatch) {
        const meta = CALLOUT_META[calloutMatch[1].toUpperCase()] || CALLOUT_META.NOTE;
        const customTitle = calloutMatch[2]?.trim();
        const bodyLines = qLines.slice(1).filter((l) => l.trim() !== '');
        const CalloutIcon = meta.Icon;
        blocks.push(
          <div key={`blk-${blkId}`} className={`dw-callout ${meta.cls}`}>
            <div className="dw-callout-title">
              <CalloutIcon size={13} />
              <span>{customTitle || (locale === 'en' ? meta.en : meta.zh)}</span>
            </div>
            {bodyLines.length > 0 && (
              <div className="dw-callout-body">
                {bodyLines.map((ql, idx) => (
                  <p key={idx}>{renderInline(ql, `co-${blkId}-${idx}`, imageActions, spaceResolver)}</p>
                ))}
              </div>
            )}
          </div>
        );
      } else {
        blocks.push(
          <blockquote key={`blk-${blkId}`}>
            {qLines.map((ql, idx) => (
              <p key={idx}>{renderInline(ql, `q-${blkId}-${idx}`, imageActions, spaceResolver)}</p>
            ))}
          </blockquote>
        );
      }
      continue;
    }

    if (listMarker.test(line)) {
      const { lists, next } = readMarkdownLists(lines, i);
      for (const list of lists) {
        blocks.push(renderMarkdownList(list, `blk-${key++}`,
          (item, itemKey) => renderInline(item, itemKey, imageActions, spaceResolver)));
      }
      i = next;
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Paragraph (consume consecutive plain lines, stopping at block constructs)
    const pLines: string[] = [lines[i++]];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trimStart().startsWith('```') &&
      !/^!\[([^\]]*)\]\(([^\s)]+)\)$/.test(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) &&
      !/^\s*(?:---+|===+|\*\*\*+)\s*$/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !lines[i].trimStart().startsWith('>') &&
      !listMarker.test(lines[i])
    ) {
      pLines.push(lines[i]);
      i += 1;
    }
    const pKey = key++;
    blocks.push(
      <p key={`blk-${pKey}`}>
        {pLines.map((pl, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInline(pl, `p-${pKey}-${idx}`, imageActions, spaceResolver)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <div className={`dw-prose ${className}`}>{blocks}</div>;
}
