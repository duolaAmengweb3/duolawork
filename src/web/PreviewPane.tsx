import { useWorkbenchMedia } from './lib/mobile-runtime.js';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ChevronDown, ExternalLink, RotateCw, Square } from 'lucide-react';
import type { PreviewState, PreviewTheme, PreviewViewport } from '../shared/preview-protocol.js';
import { Menu, MenuItem, MenuPopup, MenuTrigger } from './components/ui/menu.js';
import { useI18n } from './lib/i18n.js';
import { useViewCache, useViewData } from './view-cache.js';
import { workMateRequest } from './WorkMatePanel.js';

type Rect = { x: number; y: number; width: number; height: number; visible: boolean };
type PreviewBridge = {
  isDesktop: boolean;
  previewVisibility: (threadId: string, rect: Rect | false | null) => void;
  previewCommand: (threadId: string, action: string, args?: object) => Promise<PreviewState>;
  onPreviewState: (callback: (state: PreviewState & { threadId: string }) => void) => () => void;
};
type Shared = { url: string; agentAvailable: boolean; agentEnabled: boolean; snapshotUrl: string | null };
const layers = '[role=menu],[role=listbox],[role=dialog],[role=alertdialog],[aria-modal=true],dialog[open],:popover-open,' +
  '[data-preview-overlay],[data-slot$="-popup"],.chat-context-menu,.inference-panel,.dw-inline-panel,.mobile-sidebar-backdrop,.workmate-forward form';
const empty: PreviewState = { url: '', loading: false, canGoBack: false, canGoForward: false, errorCount: 0, detached: false };

export default function PreviewPane({ threadId }: { threadId: string }) {
  const { L } = useI18n();
  const views = useViewCache();
  const endpoint = '/api/v2/threads/' + encodeURIComponent(threadId) + '/preview';
  const { data: shared, read } = useViewData<Shared>(endpoint, 0);
  const bridge = (window as Window & { duolaworkDesktop?: PreviewBridge }).duolaworkDesktop;
  const desktop = Boolean(bridge?.isDesktop && bridge.previewCommand);
  const anchor = useRef<HTMLDivElement>(null);
  const [state, setState] = useState(empty);
  const [address, setAddress] = useState('');
  const [viewport, setViewport] = useState<PreviewViewport>('fit');
  const [theme, setTheme] = useState<PreviewTheme>('system');
  const [error, setError] = useState('');
  const restored = useRef(false);
  const addressEdited = useRef(false);

  useEffect(() => { void read().catch(() => {}); }, [read]);
  useLayoutEffect(() => {
    const node = anchor.current;
    if (!node || !desktop || !bridge) return;
    let last = '';
    let frame = 0;
    let resumeFrame = 0;
    const sync = () => {
      const area = node.getBoundingClientRect();
      const clip = node.closest('.space-content')?.getBoundingClientRect();
      const x = Math.max(0, area.left, clip?.left ?? 0);
      const y = Math.max(0, area.top, clip?.top ?? 0);
      const width = Math.min(window.innerWidth, area.right, clip?.right ?? Infinity) - x;
      const height = Math.min(window.innerHeight, area.bottom, clip?.bottom ?? Infinity) - y;
      const visible = width > 1 && height > 1 && !document.hidden &&
        ![...document.querySelectorAll(layers)].some(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
      const next = { x, y, width, height, visible };
      const key = JSON.stringify(next);
      if (key !== last) bridge.previewVisibility(threadId, next);
      last = key;
    };
    const refresh = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sync);
    };
    const hideFirst = () => {
      bridge.previewVisibility(threadId, false);
      last = '';
      cancelAnimationFrame(frame);
      cancelAnimationFrame(resumeFrame);
      resumeFrame = requestAnimationFrame(refresh);
    };
    const resize = new ResizeObserver(sync);
    resize.observe(node);
    const mutations = new MutationObserver(sync);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['class','hidden','open','style','role','aria-modal','data-state','data-slot'] });
    document.addEventListener('pointerdown', hideFirst, true);
    document.addEventListener('keydown', hideFirst, true);
    document.addEventListener('visibilitychange', sync);
    document.addEventListener('scroll', sync, true);
    window.addEventListener('resize', sync);
    const off = bridge.onPreviewState(payload => {
      if (payload.threadId === threadId) setState(payload);
    });
    sync();
    return () => {
      bridge.previewVisibility(threadId, null);
      resize.disconnect();
      mutations.disconnect();
      off();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(resumeFrame);
      document.removeEventListener('pointerdown', hideFirst, true);
      document.removeEventListener('keydown', hideFirst, true);
      document.removeEventListener('visibilitychange', sync);
      document.removeEventListener('scroll', sync, true);
      window.removeEventListener('resize', sync);
    };
  }, [bridge, desktop, threadId]);

  async function run(action: string, args?: object) {
    if (!desktop || !bridge) return;
    const next = await bridge.previewCommand(threadId, action, args);
    if (!next.error || 'url' in next) setState(next);
    if (next.error) throw new Error(next.error);
    return next;
  }

  useEffect(() => {
    if (!desktop || !shared || restored.current) return;
    restored.current = true;
    void run('status').then(current => {
      if (shared.url && current && !current.url) return run('navigate', { url: shared.url });
    }).catch(err => setError(err.message));
  }, [desktop, shared]);

  useEffect(() => { if (!addressEdited.current) setAddress(state.url || shared?.url || ''); }, [state.url, shared?.url]);

  useEffect(() => {
    if (!desktop || !shared || !state.url || state.loading || state.url === shared.url || state.error) return;
    void workMateRequest<Shared>(endpoint, 'PATCH', { url: state.url }).then(data => views.put(endpoint, data)).catch(() => {});
  }, [desktop, endpoint, state.url, state.loading, state.error, shared?.url, views]);

  const action = (name: string, args?: object) => {
    if (['back', 'forward', 'reload', 'stop'].includes(name)) addressEdited.current = false;
    setError('');
    void run(name, args).catch(err => setError(err.message));
  };
  const submit = async () => {
    setError('');
    const url = address.trim();
    if (!url) return;
    try {
      if (desktop) await run('navigate', { url });
      else views.put(endpoint, await workMateRequest<Shared>(endpoint, 'PATCH', { url }));
      addressEdited.current = false;
    } catch (error) { setError((error as Error).message); }
  };
  const snapshot = useWorkbenchMedia(shared?.snapshotUrl ?? undefined);
  const savedAddress = state.url || shared?.url || '';
  const target = /^https?:\/\//i.test(savedAddress) ? savedAddress : null;
  const viewLabels = { fit: L('自适应','Fit'), desktop: L('桌面 1280','Desktop 1280'), mobile: L('手机 390','Mobile 390') };
  const themeLabels = { system: L('跟随系统','System'), light: L('浅色','Light'), dark: L('深色','Dark') };

  return <section className="preview-pane workbench-tool" aria-label={L('网页预览','Web preview')}>
    <form className="workbench-tool-line" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <input className="dw-input min-w-0 flex-1" value={address} onChange={event => { addressEdited.current = true; setAddress(event.target.value); }}
        placeholder="https://… / :3000" aria-label={L('预览地址','Preview URL')} />
      <button className="dw-btn dw-btn-outline dw-btn-sm" type="submit">{L('打开','Open')}</button>
      {desktop && <button className="dw-btn dw-btn-ghost dw-btn-sm" type="button" disabled={!state.url}
        title={L('弹出预览窗口','Pop out preview')} aria-label={L('弹出预览窗口','Pop out preview')}
        onClick={() => action('popout')}><ExternalLink size={14} /></button>}
    </form>
    {desktop && <div className="workbench-tool-line flex-wrap">
      <button type="button" className="preview-icon" aria-label={L('后退','Back')} disabled={!state.canGoBack} onClick={() => action('back')}><ArrowLeft size={14} /></button>
      <button type="button" className="preview-icon" aria-label={L('前进','Forward')} disabled={!state.canGoForward} onClick={() => action('forward')}><ArrowRight size={14} /></button>
      <button type="button" className="preview-icon" aria-label={state.loading ? L('停止加载','Stop loading') : L('刷新','Reload')}
        disabled={!state.url && !state.loading} onClick={() => action(state.loading ? 'stop' : 'reload')}>
        {state.loading ? <Square size={13} /> : <RotateCw size={13} />}
      </button>
      <Menu>
        <MenuTrigger render={<button className="preview-icon" type="button" aria-label={L('预览尺寸','Preview size')}>{viewLabels[viewport]}<ChevronDown size={11} /></button>} />
        <MenuPopup align="start">{(['fit','desktop','mobile'] as const).map(value => <MenuItem key={value}
          onClick={() => { setViewport(value); action('viewport', { value }); }}>{viewLabels[value]}</MenuItem>)}</MenuPopup>
      </Menu>
      <Menu>
        <MenuTrigger render={<button className="preview-icon" type="button" aria-label={L('预览主题','Preview theme')}>{themeLabels[theme]}<ChevronDown size={11} /></button>} />
        <MenuPopup>{(['system','light','dark'] as const).map(value => <MenuItem key={value}
          onClick={() => { setTheme(value); action('theme', { value }); }}>{themeLabels[value]}</MenuItem>)}</MenuPopup>
      </Menu>
      {state.errorCount > 0 && <span className="preview-errors">{L(`报错 ${state.errorCount}`, `${state.errorCount} errors`)}</span>}
    </div>}
    {(error || state.error) && <p className="workbench-tool-error" role="alert">{error || state.error}</p>}
    {desktop ? <div ref={anchor} className="preview-anchor" data-testid="preview-anchor">
      {(!target || state.detached) && <p>{state.detached ? L('预览已在独立窗口打开','Preview is in a separate window') : L('输入地址开始预览','Enter an address to preview')}</p>}
    </div> : <div className="preview-fallback">
      {target ? <><div className="truncate" title={target}>{target}</div>
        <a href={target} target="_blank" rel="noopener noreferrer">{L('在新标签页打开','Open in a new tab')} ↗</a></>
        : <p>{L('输入要预览的网页地址','Enter the webpage address')}</p>}
      {snapshot && <img src={snapshot} alt={L('最近的预览截图','Latest preview screenshot')} />}
    </div>}
    {shared?.agentAvailable && <label className="preview-agent">
      <input type="checkbox" checked={shared.agentEnabled} onChange={event => {
        void workMateRequest<Shared>(endpoint, 'PATCH', { agentEnabled: event.target.checked })
          .then(data => views.put(endpoint, data)).catch(err => setError(err.message));
      }} />{L('允许 Agent 操作此对话的预览','Let the agent use this conversation preview')}
    </label>}
  </section>;
}
