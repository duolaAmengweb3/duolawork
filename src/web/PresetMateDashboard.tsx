import { useCallback, useEffect, useRef, useState } from 'react';
import { ListTodo, RefreshCw, Settings2, ChevronDown, ChevronUp, Info } from 'lucide-react';
import { useI18n } from './lib/i18n.js';
import type { PresetMateConfig, PresetMateDashboardView, PresetMateInstanceRecord } from '../shared/types.js';
import type { SpaceReferenceChip } from './CollaborationSpacePanel.js';

const b = (c: any, on: () => void, t?: string, k = 'dw-btn', ds?: boolean, ti?: string, st?: string) =>
  <button type="button" className={k} data-testid={t} data-action-status={st} disabled={ds} title={ti} onClick={on}>{c}</button>;

export default function PresetMateDashboard({
  instance, hasDesktopDialog, onQuote, onRefresh
}: {
  instance: PresetMateInstanceRecord; hasDesktopDialog: boolean;
  onQuote: (ref: SpaceReferenceChip) => void; onRefresh: () => void;
}) {
  const { L: tr } = useI18n();
  const [showInfo, setShowInfo] = useState(false);
  const [dash, setDash] = useState<PresetMateDashboardView | null>(null);
  const [conns, setConns] = useState<Array<{ id: string; name: string; status: string; service: string }> | null>(null);
  const [allDig, setAllDig] = useState(false);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const dirRef = useRef<HTMLInputElement>(null);

  const req = useCallback(async (u: string, body?: unknown, method = 'POST') => {
    const r = await fetch(u, { method, ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return { ok: r.ok, d: await r.json().catch(() => ({})) };
  }, []);
  const api = useCallback((s: string, body?: unknown, m = 'POST') =>
    req(`/api/v2/presets/${encodeURIComponent(instance.id)}${s}`, body, m), [req, instance.id]);
  const load = useCallback(async () => {
    try {
      const { ok, d } = await api('/dashboard', undefined, 'GET');
      if (ok && d.dashboard) { setDash(d.dashboard); setErr(''); }
      else setErr(d.message || '暂时无法读取看板，请重试');
    } catch { setErr('暂时无法读取看板，请重试'); }
  }, [api]);

  useEffect(() => {
    void load();
    const h = () => void load();
    window.addEventListener('preset-mate-updated', h);
    return () => window.removeEventListener('preset-mate-updated', h);
  }, [load]);

  const patch = async (config: Partial<PresetMateConfig>, status?: PresetMateInstanceRecord['status']) => {
    setErr('');
    const { ok, d } = await api('', { ...(status ? { status } : {}), config }, 'PATCH');
    if (!ok) return setErr(d.message || '保存失败');
    onRefresh();
    await load();
  };

  const act = async (k: string, s: string, body?: unknown) => {
    setErr(''); setBusy(k);
    try {
      const { ok, d } = await api(s, body);
      if (!ok) setErr(d.message || '失败');
      if (d.dashboard) setDash(d.dashboard);
      onRefresh();
    } catch { setErr('暂时未能完成操作，已有数据已保留，请重试'); } finally { setBusy(''); }
  };

  const cur = dash?.instance ?? instance, cfg = cur.config, col = Boolean(cfg.collapsed), L = dash?.labels ?? {};
  const mt = dash?.manifest.defaultModuleTitles ?? { metrics: '概览', actionList: '待确认', digestList: '摘要' };
  const visDig = allDig ? (dash?.digestCards ?? []) : (dash?.digestCards ?? []).slice(0, dash?.digestDefaultVisible ?? 5);

  const checking = busy === 'scan' || Boolean(dash?.checking);
  const sources = dash?.sources ?? [];
  const mailSources = sources.filter(s => ['google-gmail', 'netease-163-mail'].includes(s.service));
  const readyCount = mailSources.filter(s => s.state === 'ready').length;
  const checkedCount = mailSources.reduce((n, s) => n + s.checkedCount, 0);
  const issues = (dash?.gaps ?? []).filter(g => ['auth_required', 'offline', 'rate_limited'].includes(g.kind));
  const notes = (dash?.gaps ?? []).filter(g => !['auth_required', 'offline', 'rate_limited', 'incomplete_cursor'].includes(g.kind));
  const inbox = cur.presetId === 'inbox-signal';
  const openSetup = () => {
    if (conns) return setConns(null);
    setConns([]);
    void req('/api/v2/presets/probe', { presetId: instance.presetId, config: cfg, projectId: instance.projectId })
      .then(({ ok, d }) => { if (!ok) throw Error(); setConns((d.connectors ?? []).filter((c: any) => dash?.manifest.supportedServices.includes(c.service) && c.status === 'active')); })
      .catch(() => setErr('暂时无法读取已有连接，请重试'));
  };
  const stateLabel = checking ? tr('检查中', 'Checking') : cur.status === 'active' ? tr('已开启', 'Enabled') : L[cur.status] || cur.status;
  const empty = !dash?.actionCards.length && !dash?.digestCards.length;
  const noMail = inbox && !readyCount && !issues.length;

  return (
    <section className={`dw-pm-wrap ${col ? 'is-collapsed' : ''}`} data-testid="preset-dashboard">
      <header className="dw-pm-bar" data-testid="preset-dashboard-bar">
        <ListTodo size={15} aria-hidden="true" className="dw-pm-heading-icon" />
        <span className="dw-pm-title">{cur.title}</span>
        <span className={`dw-pm-pill is-${cur.status}`}>{stateLabel}</span>

        <div className="dw-pm-btns">
          {b(<><RefreshCw size={13} aria-hidden="true" /><span>{checking ? tr('检查中…', 'Checking…') : inbox ? tr('检查新邮件', 'Check now') : tr('检查更新', 'Check now')}</span></>, () => void act('scan', '/scan'), 'preset-scan-btn', 'dw-btn', checking || cur.status === 'disabled' || cur.status === 'paused')}
          {b(<><Settings2 size={13} aria-hidden="true" /><span>{tr('设置', 'Settings')}</span></>, openSetup, 'preset-setup-btn')}
          {b(<>{col ? <ChevronDown size={14} /> : <ChevronUp size={14} />}<span>{col ? tr('展开', 'Expand') : tr('收起', 'Collapse')}</span></>, () => void patch({ collapsed: !col }), 'preset-collapse-btn')}
        </div>
      </header>
      {!col && !dash && <div className="dw-pm-body" aria-busy={!err}>
        {!err ? <div className="dw-pm-skeleton" aria-label={tr('正在读取看板', 'Loading dashboard')}><i /><i /><i /></div>
          : <div className="dw-pm-empty"><p>{err}</p>{b(tr('重试', 'Retry'), () => void load())}</div>}
      </div>}
      {!col && dash && (
        <div className="dw-pm-body">
          {err && <div className="dw-pm-err" role="alert">{err}{b(tr('重试', 'Retry'), () => { setErr(''); void load(); })}</div>}
          <div className="dw-pm-overview">
            <div className="dw-pm-context"><span>{inbox
              ? readyCount ? tr(`已复用 ${readyCount} 个邮箱连接`, `${readyCount} existing mail connections`) : tr('使用凭证器中的已有连接', 'Using your saved connections')
              : tr('自动检查', 'Automatic checks')}</span>
              {b(<><Info size={12} /><span>{tr('数据源与范围', 'Sources and coverage')}</span></>, () => setShowInfo(v => !v), 'preset-source-details', 'dw-pm-qbtn')}
            </div>
            <p>{inbox ? tr(`最近 ${cfg.lookbackDays} 天 · ${checkedCount ? `最近已检查 ${checkedCount} 封邮件` : '按账号持续检查重要邮件与订阅线索'}`, `Last ${cfg.lookbackDays} days · ${checkedCount ? `${checkedCount} messages checked` : 'Checking mail and bills'}`) : cur.coverageSummary}</p>
          </div>
          {issues.length > 0 && <div className="dw-pm-gaps" role="status" data-testid="preset-gaps">
            <div className="dw-pm-context"><Info size={14} /><strong>{tr('有账号暂时无法读取，已有结果保留', 'Some accounts are unavailable')}</strong></div>
            {issues.map((g, i) => <p key={i} title={g.summary}>{g.sourceLabel} · {g.kind === 'auth_required' ? tr('已有授权待核验', 'Saved authorization needs checking') : g.kind === 'rate_limited' ? tr('稍后继续检查', 'Will retry later') : tr('暂时无法读取', 'Temporarily unavailable')}</p>)}
            {b(tr('重试现有连接', 'Retry saved connections'), () => void act('scan', '/scan'), undefined, 'dw-btn', checking)}
          </div>}
          {!empty && <div className="dw-pm-metrics" data-testid="preset-metrics">{dash.metrics.filter(m => !['inflight', 'connection_issues'].includes(m.key) || Number(m.value) > 0).map(m => <div key={m.key} className={`dw-pm-metric is-${m.tone || 'neutral'}`}><b>{m.value}</b><span>{m.label}</span></div>)}</div>}
          {showInfo && <div className="dw-pm-source-info" data-testid="preset-source-info">
            <p>{tr('沿用已有凭证和连接，无需重复授权。', 'Uses your saved connections.')}</p>
            {sources.map(s => <div key={s.id}><strong>{s.name}</strong><span>{s.state === 'ready' ? tr('已连接', 'Connected') : s.state === 'unsupported' ? tr('已连接，暂不支持此看板的自动汇总', 'Summaries unavailable') : tr('等待恢复检查', 'Waiting to resume checks')}</span></div>)}
            {notes.map((g, i) => <p key={i} className="dw-pm-scope-note">{g.summary}</p>)}
          </div>}
          {conns !== null && (
            <div className="dw-pm-setup" data-testid="preset-setup">
              <p className="dw-pm-setup-hint">{tr('选择已有数据源，无需重复授权。', 'Choose saved sources.')}</p>
              <div className="dw-pm-row"><b>{tr('数据源与偏好', 'Sources and preferences')}</b>{b(cfg.enabled ? '停用' : '启用', () => void patch({ enabled: !cfg.enabled }, cfg.enabled ? 'disabled' : 'active'))}</div>

              {conns.length > 0 && <div className="dw-pm-checks">{conns.map(c => {
                const on = !cfg.connectorIds.length || cfg.connectorIds.includes(c.id);
                const selectedIds = cfg.connectorIds.length ? cfg.connectorIds : conns.map(item => item.id);
                return <label key={c.id}><input type="checkbox" checked={on} onChange={() => { const next = on ? selectedIds.filter(x => x !== c.id) : [...selectedIds, c.id]; void patch({ connectorIds: next, ...(inbox && !next.length ? {enabled: false} : {}) }); }} /><span>{c.name}</span></label>;
              })}</div>}
              {dash.manifest.supportsLocalDirectories && (
                <div className="dw-pm-dirs">
                  <div className="dw-pm-row">
                    <input ref={dirRef} className="dw-input" placeholder="目录路径…" />
                    {b('添加', () => { const p = dirRef.current?.value.trim(); if (p) { dirRef.current!.value = ''; void patch({ localDirectories: [...new Set([...cfg.localDirectories, p])] }); } })}
                    {hasDesktopDialog && b('选文件夹', () => void req('/api/v2/desktop/choose-directory', {}).then(({ d }) => d.path && patch({ localDirectories: [...new Set([...cfg.localDirectories, d.path])] })))}
                  </div>
                  {cfg.localDirectories.map(d => <div key={d} className="dw-pm-dir-item"><code>{d}</code>{b('✕', () => void patch({ localDirectories: cfg.localDirectories.filter(x => x !== d) }), undefined, '')}</div>)}
                </div>
              )}
              <div className="dw-pm-row"><span>时间窗</span>{[7, 30, 90, 180].map(d => <span key={d}>{b(`${d}天`, () => void patch({ lookbackDays: d }), undefined, `dw-btn ${cfg.lookbackDays === d ? 'is-on' : ''}`)}</span>)}</div>
              {dash.autoRules.length > 0 && <div className="dw-pm-rules">{dash.autoRules.map(r => <label key={r.id}><input type="checkbox" checked={r.enabled} onChange={() => void api(`/rules/${encodeURIComponent(r.id)}`, { enabled: !r.enabled }, 'PATCH').then(load)} /><span>{r.label} ({r.presetVersion})</span></label>)}</div>}
            </div>
          )}
          {empty && <div className="dw-pm-result-empty" data-testid="preset-result-empty">
            <ListTodo size={22} aria-hidden="true" /><strong>{checking ? tr('正在检查新邮件', 'Checking new messages') : issues.length ? tr('保留已有结果，稍后继续检查', 'Saved results remain') : noMail ? tr('暂未找到可读取的邮箱', 'No readable mailbox found') : !cur.lastSuccessAt ? tr('等待首次检查', 'Ready to check') : tr('本轮暂未发现需要处理的事项', 'Nothing found in this pass')}</strong>
            <p>{tr('重要邮件和订阅线索会汇总在这里。', 'Important mail and billing updates appear here.')}</p>
            {!checking && b(noMail ? tr('查看已有数据源', 'View saved sources') : tr('立即检查', 'Check now'), () => noMail ? openSetup() : void act('scan', '/scan'), undefined, 'dw-btn', cur.status === 'disabled' || cur.status === 'paused')}
          </div>}
          {([
            ['action_list', mt.actionList, dash.actionCards, dash.actionCards.length, 'preset-mod-actions', 'preset-toggle-actions', 'preset-quote-mod-actions', 'preset-card'],
            ['digest_list', mt.digestList, visDig, dash.digestTotalCount, 'preset-mod-digest', 'preset-toggle-digest', 'preset-quote-mod-digest', 'preset-digest-card']
          ] as const).map(([key, title, list, total, modId, togId, qId, cardId]) => {
            if (!total) return null;
            const mCol = Boolean(cfg.collapsedModules?.[key]);
            return (
              <div key={key} className="dw-pm-mod" data-testid={modId}>
                <div className="dw-pm-mod-hd">
                  {b(`${mCol ? '▸' : '▾'} ${title} (${total})`, () => void patch({ collapsedModules: { ...cfg.collapsedModules, [key]: !mCol } }), togId, 'dw-pm-toggle')}
                  {b('↘ 引用本模块', () => onQuote({ kind: 'preset_module', id: `${cur.id}:${key}`, title: `${cur.title}·${title}`, snippet: `[${cur.title}·${title}·${total}条] ${list.slice(0, 3).map(c => c.title).join('/')}` }), qId, 'dw-pm-qbtn')}
                </div>
                {!mCol && <div className="dw-pm-list">
                  {list.length === 0 && <div className="dw-pm-empty">暂无记录</div>}
                  {list.map(c => (
                    <div key={c.id} className="dw-pm-card" data-testid={cardId}>
                      <div className="dw-pm-card-top"><span className={`dw-pm-ev is-${c.evidenceLevel}`}>{L[c.evidenceLevel] || c.evidenceLevel}</span><strong>{c.title}</strong><small>{c.sourceLabel}</small></div>
                      <p>{c.summary}</p>
                      <div className="dw-pm-card-acts">
                        {key === 'action_list' && c.actions.map(a => {
                          const run = busy === a.id || a.status === 'running';
                          if (a.capabilityStatus === 'unsupported' || a.capabilityStatus === 'readonly') return <span key={a.id}>{b(a.label, () => {}, undefined, 'dw-btn', true, a.disabledReason)}</span>;
                          if (a.status === 'succeeded' && a.reversible && !a.rolledBack) return <span key={a.id}>{b('撤销', () => void act(a.id, `/actions/${encodeURIComponent(a.id)}/rollback`, {}), undefined, 'dw-btn', run)}</span>;
                          if (a.status === 'succeeded') return <span key={a.id} className="dw-pm-done">{a.rolledBack ? '已恢复' : '已完成'}</span>;
                          return <span key={a.id}>{b(run ? '执行中…' : a.status === 'unknown' ? '回读核对' : a.label, () => void act(a.id, `/actions/${encodeURIComponent(a.id)}/execute`, {}), undefined, 'dw-btn', run, undefined, a.status)}</span>;
                        })}
                        {b('忽略', () => void act(c.id, `/cards/${encodeURIComponent(c.id)}/ignore`))}
                        {b('↘ 引用聊聊', () => onQuote({ kind: 'preset_card', id: c.id, title: c.title, snippet: `[${c.title}] ${c.summary} (${c.sourceLabel})` }), key === 'action_list' ? 'preset-quote-card' : undefined)}
                      </div>
                      {key === 'action_list' && c.actions.some(a => a.error) && <div className="dw-pm-err">{c.actions.find(a => a.error)?.error}</div>}
                    </div>
                  ))}
                  {key === 'digest_list' && !allDig && dash.digestTotalCount > visDig.length && b(`展开其余 ${dash.digestTotalCount - visDig.length} 条（共 ${dash.digestTotalCount} 条）`, () => setAllDig(true), 'preset-digest-more', 'dw-btn dw-pm-more')}
                </div>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
