import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Pencil, Plus, X } from 'lucide-react';
import type { ThreadLiveStatus, ThreadRecord, WorkMateRecord } from '../shared/types.js';
import { useI18n } from './lib/i18n.js';

const SHORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;

export function dotClassForStatus(status: ThreadLiveStatus | undefined): string {
  switch (status) {
    case 'waiting_approval':
      return 'is-wait';
    case 'running':
    case 'queued':
      return 'is-run';
    case 'watching':
      return 'is-watch';
    default:
      return 'is-idle';
  }
}

function suggestNextMateShortId(existingIdsLower: Set<string>): string {
  let n = 1;
  while (existingIdsLower.has(`m${n}`)) n += 1;
  return `M${n}`;
}

export function MateTabBar({
  mainThread,
  mates,
  activeThreadId,
  creatingMate,
  allExistingShortIds,
  onSelect,
  onCreateMate,
  onUpdateMate
}: {
  mainThread: ThreadRecord;
  mates: WorkMateRecord[];
  activeThreadId: string;
  creatingMate: boolean;
  allExistingShortIds: Set<string>;
  onSelect: (threadId: string) => void;
  onCreateMate: (input: { title?: string; shortId?: string }) => Promise<void>;
  onUpdateMate: (threadId: string, patch: { title?: string; shortId?: string }) => Promise<void>;
}) {
  const { L } = useI18n();
  const [popover, setPopover] = useState<
    | { mode: 'create' }
    | { mode: 'edit'; threadId: string; originalTitle: string; originalShortId: string }
    | null
  >(null);
  const [nameInput, setNameInput] = useState('');
  const [idInput, setIdInput] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  const openCreate = () => {
    setNameInput('');
    setIdInput(suggestNextMateShortId(allExistingShortIds));
    setSubmitError('');
    setPopover({ mode: 'create' });
  };

  const openEdit = (thread: ThreadRecord) => {
    setNameInput(thread.title);
    setIdInput(thread.shortId || '');
    setSubmitError('');
    setPopover({
      mode: 'edit',
      threadId: thread.id,
      originalTitle: thread.title,
      originalShortId: thread.shortId || ''
    });
  };

  useEffect(() => {
    if (!popover) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopover(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setPopover(null);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [popover]);

  useEffect(() => {
    setPopover(null);
  }, [mainThread.id]);

  const normalizedId = idInput.trim().replace(/^#+/, '');
  const idValidationError = useMemo(() => {
    if (!popover) return '';
    if (!normalizedId) return L('请输入唯一 ID', 'Enter a unique ID');
    if (!SHORT_ID_RE.test(normalizedId)) {
      return L('ID 仅支持 1-24 位字母、数字、- 或 _，且以字母或数字开头', 'Use 1-24 letters, numbers, - or _ starting with a letter/number');
    }
    const lower = normalizedId.toLowerCase();
    const sameAsOwn = popover.mode === 'edit' && popover.originalShortId.toLowerCase() === lower;
    if (!sameAsOwn && allExistingShortIds.has(lower)) {
      return L('该 ID 已被占用，请换一个', 'This ID is already taken');
    }
    return '';
  }, [popover, normalizedId, allExistingShortIds, L]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!popover || submitting) return;
    if (idValidationError) {
      setSubmitError(idValidationError);
      return;
    }
    setSubmitting(true);
    setSubmitError('');
    try {
      if (popover.mode === 'create') {
        await onCreateMate({
          ...(nameInput.trim() ? { title: nameInput.trim() } : {}),
          shortId: normalizedId
        });
      } else {
        const nextTitle = nameInput.trim() || popover.originalTitle;
        await onUpdateMate(popover.threadId, {
          ...(nextTitle !== popover.originalTitle ? { title: nextTitle } : {}),
          ...(normalizedId !== popover.originalShortId ? { shortId: normalizedId } : {})
        });
      }
      setPopover(null);
    } catch (err) {
      setSubmitError((err as Error).message || L('操作失败', 'Request failed'));
    } finally {
      setSubmitting(false);
    }
  };

  const sortedMates = useMemo(
    () =>
      [...mates].sort((a, b) => {
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return a.thread.createdAt.localeCompare(b.thread.createdAt);
      }),
    [mates]
  );

  const mainStatus = mainThread.liveStatus ?? 'idle';
  const mainActive = activeThreadId === mainThread.id;

  return (
    <div className="mate-tabbar-shell">
      <div className="mate-tabbar coss-scroll" role="tablist" aria-label={L('会话与 Mate 标签', 'Conversation and Mate tabs')}>
        <button
          type="button"
          className={`mate-tab-btn ${mainActive ? 'active' : ''}`}
          aria-current={mainActive ? 'true' : undefined}
          title={`${mainThread.title}${mainThread.shortId ? ` · ${mainThread.shortId}` : ''}`}
          onClick={() => onSelect(mainThread.id)}
        >
          <span className={`thread-status-dot ${dotClassForStatus(mainStatus)}`} aria-hidden="true" />
          <span className="mate-tab-name">{L('主对话', 'Main')}</span>
          {mainThread.shortId && <code className="mate-tab-id">{mainThread.shortId}</code>}
          {mainStatus === 'waiting_approval' && (
            <span className="mate-tab-badge is-wait">{L('待确认', 'Approval')}</span>
          )}
          {(mainStatus === 'running' || mainStatus === 'queued') && (
            <span className="mate-tab-badge is-run">{L('运行中', 'Running')}</span>
          )}
        </button>

        {sortedMates.map(mate => {
          const status = mate.activity ?? mate.thread.liveStatus ?? 'idle';
          const selected = activeThreadId === mate.thread.id;
          const shortId = mate.thread.shortId ?? '';
          const showIdBadge = Boolean(shortId) && mate.thread.title.trim().toLowerCase() !== shortId.toLowerCase();
          return (
            <div key={mate.thread.id} className={`mate-tab-wrap ${selected ? 'active' : ''}`}>
              <button
                type="button"
                className="mate-tab-btn"
                aria-label={mate.thread.title}
                aria-current={selected ? 'true' : undefined}
                aria-description={
                  status === 'waiting_approval'
                    ? L('待确认', 'Waiting for approval')
                    : status === 'running'
                      ? L('执行中', 'Running')
                      : status === 'queued'
                        ? L('排队中', 'Queued')
                        : status === 'watching'
                          ? L('已设唤醒', 'Watching')
                          : undefined
                }
                title={`${mate.thread.title}${shortId ? ` (${shortId})` : ''} · ${L('双击编辑名称与 ID', 'Double-click to rename or change ID')}`}
                onClick={() => onSelect(mate.thread.id)}
                onDoubleClick={() => openEdit(mate.thread)}
              >
                <span className={`thread-status-dot ${dotClassForStatus(status)}`} aria-hidden="true" />
                <span className="mate-tab-name">{mate.thread.title}</span>
                {showIdBadge && <code className="mate-tab-id">{shortId}</code>}
                {status === 'waiting_approval' && (
                  <span className="mate-tab-badge is-wait">{L('待确认', 'Approval')}</span>
                )}
                {(status === 'running' || status === 'queued') && (
                  <span className="mate-tab-badge is-run">{L('运行中', 'Running')}</span>
                )}
              </button>
              <button
                type="button"
                className="mate-tab-edit"
                aria-label={L(`编辑 ${mate.thread.title}`, `Edit ${mate.thread.title}`)}
                title={L('重命名 / 修改唯一 ID', 'Rename / Edit ID')}
                onClick={() => openEdit(mate.thread)}
              >
                <Pencil size={11} />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          className="mate-tab-add"
          disabled={creatingMate}
          onClick={() => {
            if (popover?.mode === 'create') setPopover(null);
            else openCreate();
          }}
        >
          <Plus size={13} />
          <span>{creatingMate ? L('创建中…', 'Creating…') : L('新建 Mate', 'New Mate')}</span>
        </button>
      </div>

      {popover && (
        <div
          ref={popoverRef}
          className="mate-popover"
          role="dialog"
          aria-label={popover.mode === 'create' ? L('新建 Mate', 'New Mate') : L('编辑 Mate', 'Edit Mate')}
        >
          <form onSubmit={e => void handleSubmit(e)}>
            <div className="mate-popover-head">
              <strong>{popover.mode === 'create' ? L('新建 Mate', 'New Mate') : L('编辑 Mate', 'Edit Mate')}</strong>
              <button type="button" className="mate-popover-close" aria-label={L('关闭', 'Close')} onClick={() => setPopover(null)}>
                <X size={13} />
              </button>
            </div>
            <label className="mate-field">
              <span>{L('名称', 'Name')}</span>
              <input
                type="text"
                autoFocus
                className="dw-input"
                maxLength={100}
                value={nameInput}
                onChange={e => setNameInput(e.target.value)}
                placeholder={
                  popover.mode === 'create'
                    ? L('自定义名称（可留空，如：日志搭档）', 'Custom name (optional)')
                    : L('输入名称', 'Enter name')
                }
                aria-label={L('Mate 名称', 'Mate name')}
              />
            </label>
            <label className="mate-field">
              <span>{L('唯一 ID', 'Unique ID')}</span>
              <input
                type="text"
                className="dw-input mate-id-input"
                maxLength={24}
                value={idInput}
                onChange={e => {
                  setIdInput(e.target.value);
                  setSubmitError('');
                }}
                placeholder="M2"
                aria-label={L('Mate 唯一 ID', 'Mate unique ID')}
              />
            </label>
            {(submitError || idValidationError) && (
              <p className="mate-popover-error" role="alert">{submitError || idValidationError}</p>
            )}
            <div className="mate-popover-actions">
              <button type="button" className="dw-btn dw-btn-ghost dw-btn-sm" onClick={() => setPopover(null)}>
                {L('取消', 'Cancel')}
              </button>
              <button type="submit" className="dw-btn dw-btn-primary dw-btn-sm" disabled={submitting}>
                <Check size={13} />
                <span>{popover.mode === 'create' ? L('创建', 'Create') : L('保存', 'Save')}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
