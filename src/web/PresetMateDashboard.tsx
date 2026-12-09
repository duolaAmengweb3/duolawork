import { useCallback, useEffect, useRef, useState } from 'react';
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
  const [dash, setDash] = useState<PresetMateDashboardView | null>(null);
  const [conns, setConns] = useState<Array<{ id: string; name: string }> | null>(null);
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
    const { ok, d } = await api('/dashboard', undefined, 'GET').catch(() => ({ ok: false, d: {} }));
    if (ok && d.dashboard) setDash(d.dashboard);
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
    } finally { setBusy(''); }
  };

  const cur = dash?.instance ?? instance, cfg = cur.config, col = Boolean(cfg.collapsed), L = dash?.labels ?? {};
  const mt = dash?.manifest.defaultModuleTitles ?? { metrics: '概览', actionList: '待确认', digestList: '摘要' };
  const visDig = allDig ? (dash?.digestCards ?? []) : (dash?.digestCards ?? []).slice(0, dash?.digestDefaultVisible ?? 5);

  return (
    <section className={`dw-pm-wrap ${col ? 'is-collapsed' : ''}`} data-testid="preset-dashboard">
      <header className="dw-pm-bar" data-testid="preset-dashboard-bar">
        <span className="dw-pm-title">{cur.title}</span>
        <span className={`dw-pm-pill is-${cur.status}`}>{L[cur.status] || cur.status}</span>
        <span className="dw-pm-cov" title={cur.coverageSummary || ''}>{cur.coverageSummary || '请配置后扫描'}</span>
        <div className="dw-pm-btns">
          {b(busy === 'scan' ? '巡检中…' : '↻ 扫一次', () => void act('scan', '/scan'), 'preset-scan-btn', 'dw-btn', busy === 'scan' || cur.status === 'disabled' || cur.status === 'paused')}
          {b('⚙ 配置', () => {
            if (conns) return setConns(null);
            setConns([]);
            void req('/api/v2/presets/probe', { presetId: instance.presetId, config: cfg, projectId: instance.projectId }).then(({ d }) => Array.isArray(d.connectors) && setConns(d.connectors)).catch(() => {});
          }, 'preset-setup-btn')}
          {b(col ? '▾ 展开' : '▴ 收起', () => void patch({ collapsed: !col }), 'preset-collapse-btn')}
        </div>
      </header>
      {!col && dash && (
        <div className="dw-pm-body">
          {err && <div className="dw-pm-err">{err}</div>}
          {dash.gaps.length > 0 && <div className="dw-pm-gaps" data-testid="preset-gaps">{dash.gaps.map((g, i) => <div key={i}>⚠ {g.summary}</div>)}</div>}
          <div className="dw-pm-metrics" data-testid="preset-metrics">{dash.metrics.map(m => <div key={m.key} className={`dw-pm-metric is-${m.tone || 'neutral'}`}><b>{m.value}</b><span>{m.label}</span></div>)}</div>
          {conns !== null && (
            <div className="dw-pm-setup" data-testid="preset-setup">
              <div className="dw-pm-row"><b>能力矩阵与数据源</b>{b(cfg.enabled ? '停用' : '启用', () => void patch({ enabled: !cfg.enabled }, cfg.enabled ? 'disabled' : 'active'))}</div>
              <div className="dw-pm-caps">{dash.capabilities.map((c, i) => <div key={i} className="dw-pm-cap"><span>{c.connectorName}·{c.label}</span><em className={`is-${c.status}`}>{L[c.status] || c.status}</em>{c.reason && <small>{c.reason}</small>}</div>)}</div>
              {conns.length > 0 && <div className="dw-pm-checks">{conns.map(c => {
                const on = cfg.connectorIds.includes(c.id);
                return <label key={c.id}><input type="checkbox" checked={on} onChange={() => void patch({ connectorIds: on ? cfg.connectorIds.filter(x => x !== c.id) : [...cfg.connectorIds, c.id] })} /><span>{c.name}</span></label>;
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
          {([
            ['action_list', mt.actionList, dash.actionCards, dash.actionCards.length, 'preset-mod-actions', 'preset-toggle-actions', 'preset-quote-mod-actions', 'preset-card'],
            ['digest_list', mt.digestList, visDig, dash.digestTotalCount, 'preset-mod-digest', 'preset-toggle-digest', 'preset-quote-mod-digest', 'preset-digest-card']
          ] as const).map(([key, title, list, total, modId, togId, qId, cardId]) => {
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
