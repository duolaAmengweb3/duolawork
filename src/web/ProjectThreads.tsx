import React, { useState } from 'react';
import { ChevronDown, ChevronRight, FolderOpen, Pin, Plus } from 'lucide-react';
import type { ProjectRecord, ThreadRecord } from '../shared/types.js';
import { useI18n } from './lib/i18n.js';

export function ProjectThreads({ projects, threads, renderThread, onCreate }: {
  projects: ProjectRecord[]; threads: ThreadRecord[]; renderThread: (thread: ThreadRecord) => React.ReactNode;
  onCreate: (projectId: string) => void;
}) {
  const { L } = useI18n();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const pinned = threads.filter(thread => thread.pinnedAt);
  const groups = projects.filter(project => !project.archived || threads.some(thread => thread.projectId === project.id))
    .map(project => ({ project, rows: threads.filter(thread => !thread.pinnedAt && thread.projectId === project.id) }));
  const unknown = threads.filter(thread => !thread.pinnedAt && !projects.some(project => project.id === thread.projectId));
  return <>
    {pinned.length > 0 && <section aria-label={L('置顶', 'Pinned')}><div className="project-group-label"><Pin size={13}/>{L('置顶', 'Pinned')}</div>{pinned.map(renderThread)}</section>}
    {groups.filter(group => group.rows.length || group.project.id === 'default').map(({project, rows}) =>
      <section key={project.id} data-project-id={project.id}>
        <div className="project-group-heading">
          <button type="button" aria-expanded={!collapsed.has(project.id)} onClick={() => setCollapsed(previous => {
            const next = new Set(previous); if (next.has(project.id)) next.delete(project.id); else next.add(project.id); return next;
          })}>{collapsed.has(project.id) ? <ChevronRight size={13}/> : <ChevronDown size={13}/>}<FolderOpen size={13}/><span>{project.id === 'default' ? L('通用对话', 'General') : project.title}</span></button>
          <button type="button" aria-label={L('在 ' + project.title + ' 中新建对话', 'New conversation in ' + project.title)}
            onClick={() => onCreate(project.id)}><Plus size={14}/></button>
        </div>
        {!collapsed.has(project.id) && rows.map(renderThread)}
      </section>)}
    {unknown.map(renderThread)}
  </>;
}
