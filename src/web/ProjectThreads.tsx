import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen, Pin, Plus } from 'lucide-react';
import type { ProjectRecord, ThreadRecord } from '../shared/types.js';
import { Menu, MenuTrigger, MenuPopup, MenuItem } from './components/ui/menu.js';
import { useI18n } from './lib/i18n.js';

const COLLAPSED_PROJECTS_KEY = 'dw2-collapsed-projects-v1';
const PER_PROJECT_LIMIT = 5;

function loadCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_PROJECTS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((item): item is string => typeof item === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

export function ProjectThreads({
  projects,
  threads,
  renderThread,
  onCreate,
  filterActive = false,
  urgentIds,
  activeMainId
}: {
  projects: ProjectRecord[];
  threads: ThreadRecord[];
  renderThread: (thread: ThreadRecord) => React.ReactNode;
  onCreate: (projectId: string, strategy?: 'root' | 'worktree') => void;
  filterActive?: boolean;
  urgentIds?: Set<string>;
  activeMainId?: string;
}) {
  const { L } = useI18n();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => loadCollapsedProjects());
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...collapsed]));
    } catch {
      // Ignore storage quota errors cleanly
    }
  }, [collapsed]);

  const toggleCollapsed = (projectId: string) => {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const toggleExpandedRows = (projectId: string) => {
    setExpandedProjects(previous => {
      const next = new Set(previous);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };

  const pinned = threads.filter(thread => thread.pinnedAt);
  const groups = projects
    .filter(project => !project.archived || threads.some(thread => thread.projectId === project.id))
    .map(project => ({ project, rows: threads.filter(thread => !thread.pinnedAt && thread.projectId === project.id) }));
  const unknown = threads.filter(thread => !thread.pinnedAt && !projects.some(project => project.id === thread.projectId));

  return (
    <>
      {pinned.length > 0 && (
        <section aria-label={L('置顶', 'Pinned')}>
          <div className="project-group-label">
            <Pin size={12} />
            <span>{L('置顶', 'Pinned')}</span>
          </div>
          {pinned.map(renderThread)}
        </section>
      )}
      {groups
        .filter(group => (filterActive ? group.rows.length > 0 : group.rows.length > 0 || group.project.id === 'default'))
        .map(({ project, rows }) => {
          const isCollapsed = !filterActive && collapsed.has(project.id);
          const isFullyExpanded = filterActive || expandedProjects.has(project.id) || rows.length <= PER_PROJECT_LIMIT;
          let visibleRows = rows;
          if (!isFullyExpanded) {
            const mustShow = new Set(
              rows
                .filter(row => row.id === activeMainId || urgentIds?.has(row.id))
                .map(row => row.id)
            );
            const prioritized = [
              ...rows.filter(row => mustShow.has(row.id)),
              ...rows.filter(row => !mustShow.has(row.id))
            ].slice(0, Math.max(PER_PROJECT_LIMIT, mustShow.size));
            const chosenIds = new Set(prioritized.map(row => row.id));
            visibleRows = rows.filter(row => chosenIds.has(row.id));
          }
          const hiddenCount = rows.length - visibleRows.length;

          return (
            <section key={project.id} data-project-id={project.id}>
              <div className="project-group-heading">
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleCollapsed(project.id)}
                >
                  {isCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                  {isCollapsed ? (
                    <Folder size={13} className="project-group-folder" aria-hidden="true" />
                  ) : (
                    <FolderOpen size={13} className="project-group-folder" aria-hidden="true" />
                  )}
                  <span className="project-group-name">{project.id === 'default' ? L('通用对话', 'General') : project.title}</span>
                  {rows.length > 0 && <span className="project-group-count">{rows.length}</span>}
                </button>
                {project.workspaceRoot ? (
                  <Menu>
                    <MenuTrigger
                      render={
                        <button
                          type="button"
                          className="project-group-add"
                          aria-label={L('在 ' + project.title + ' 中新建对话', 'New conversation in ' + project.title)}
                        >
                          <Plus size={14} />
                        </button>
                      }
                    />
                    <MenuPopup align="end">
                      <MenuItem onClick={() => onCreate(project.id, 'worktree')}>
                        {L('独立工作树', 'Isolated worktree')}
                      </MenuItem>
                      <MenuItem onClick={() => onCreate(project.id, 'root')}>
                        {L('当前项目目录', 'Current project folder')}
                      </MenuItem>
                    </MenuPopup>
                  </Menu>
                ) : (
                  <button
                    type="button"
                    className="project-group-add"
                    aria-label={L('在 ' + project.title + ' 中新建对话', 'New conversation in ' + project.title)}
                    onClick={() => onCreate(project.id)}
                  >
                    <Plus size={14} />
                  </button>
                )}
              </div>
              {!isCollapsed && (
                <div className="project-group-items">
                  {visibleRows.map(renderThread)}
                  {rows.length > PER_PROJECT_LIMIT && !filterActive && (
                    <button
                      type="button"
                      className="project-more-btn"
                      onClick={() => toggleExpandedRows(project.id)}
                    >
                      {hiddenCount > 0
                        ? L(`展开其余 ${hiddenCount} 条…`, `Show ${hiddenCount} more…`)
                        : L('收起', 'Show less')}
                    </button>
                  )}
                </div>
              )}
            </section>
          );
        })}
      {unknown.map(renderThread)}
    </>
  );
}
