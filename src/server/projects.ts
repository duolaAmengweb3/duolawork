import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DuolaWorkDatabase } from './db.js';
import type { ProjectRecord } from '../shared/types.js';

export function migrateProjects(db: DuolaWorkDatabase) {
  db.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS v2_projects (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT UNIQUE,
      default_env_mode TEXT NOT NULL DEFAULT 'local',
      auto_pull INTEGER NOT NULL DEFAULT 0, start_from_origin INTEGER NOT NULL DEFAULT 1,
      default_member_id TEXT REFERENCES v2_members(id), default_model_json TEXT,
      scripts_json TEXT NOT NULL DEFAULT '[]', icon_json TEXT,
      pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_projects_pinned_updated ON v2_projects(archived, pinned DESC, updated_at DESC);
  `);
  const now = new Date().toISOString();
  db.sqlite.prepare("INSERT OR IGNORE INTO v2_projects(id,title,created_at,updated_at) VALUES('default','通用对话',?,?)").run(now, now);
  if (db.getSetting('projects.migrated', false)) return;
  db.inTransaction(() => {
    const records = db.sqlite.prepare("SELECT DISTINCT workspace_path FROM v2_threads WHERE workspace_path IS NOT NULL AND TRIM(workspace_path) != '' AND (project_id='default' OR project_id NOT IN (SELECT id FROM v2_projects))")
      .all() as { workspace_path: string }[];
    for (const record of records) {
      try {
        const project = ensureWorkspaceProject(db, record.workspace_path);
        db.sqlite.prepare("UPDATE v2_threads SET project_id=? WHERE workspace_path=? AND (project_id='default' OR project_id NOT IN (SELECT id FROM v2_projects))")
          .run(project.id, record.workspace_path);
      } catch { /* Older invalid paths retain their existing conversation. */ }
    }
    db.setSetting('projects.migrated', true);
  });
}

function normalizeRoot(input: string): string {
  const platformPath = /^[A-Za-z]:[\\/]|^\\\\/.test(input) ? path.win32 : path;
  if (!input.trim() || input.includes('\0') || !platformPath.isAbsolute(input.trim())) throw new Error('请选择项目的绝对目录');
  return platformPath.resolve(input.trim());
}

export function ensureWorkspaceProject(db: DuolaWorkDatabase, root: string): ProjectRecord {
  const normalized = normalizeRoot(root);
  const existing = db.sqlite.prepare('SELECT * FROM v2_projects WHERE workspace_root=?').get(normalized)
    ?? (process.platform === 'darwin'
      ? db.sqlite.prepare('SELECT * FROM v2_projects WHERE LOWER(workspace_root)=LOWER(?) LIMIT 1').get(normalized)
      : undefined);
  if (existing) return mapProject(existing);
  const now = new Date().toISOString();
  const id = 'project_' + randomUUID();
  db.sqlite.prepare('INSERT INTO v2_projects(id,title,workspace_root,created_at,updated_at) VALUES(?,?,?,?,?)')
    .run(id, (normalized.includes('\\') ? path.win32 : path).basename(normalized) || normalized, normalized, now, now);
  if (db.workspaces) db.workspaces.setProjectRoot(id, 'local', normalized);
  return getProject(db, id)!;
}

export function mapProject(row: Record<string, unknown>): ProjectRecord {
  return { id: String(row.id), title: String(row.title), workspaceRoot: row.workspace_root ? String(row.workspace_root) : null,
    defaultEnvMode: row.default_env_mode === 'worktree' ? 'worktree' : 'local', autoPull: Boolean(row.auto_pull),
    startFromOrigin: Boolean(row.start_from_origin), defaultMemberId: row.default_member_id ? String(row.default_member_id) : null,
    defaultModel: row.default_model_json ? JSON.parse(String(row.default_model_json)) : null,
    scripts: JSON.parse(String(row.scripts_json)), icon: row.icon_json ? JSON.parse(String(row.icon_json)) : null,
    pinned: Boolean(row.pinned), archived: Boolean(row.archived), createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}
export function getProject(db: DuolaWorkDatabase, id: string) {
  const row = db.sqlite.prepare('SELECT * FROM v2_projects WHERE id=?').get(id);
  return row ? mapProject(row) : null;
}
export function listProjects(db: DuolaWorkDatabase, archived?: boolean) {
  return db.sqlite.prepare('SELECT * FROM v2_projects' + (archived === undefined ? '' : ' WHERE archived=?') + ' ORDER BY pinned DESC, updated_at DESC')
    .all(...(archived === undefined ? [] : [Number(archived)])).map(mapProject);
}
export function updateProject(db: DuolaWorkDatabase, id: string, patch: Partial<ProjectRecord>) {
  const current = getProject(db, id);
  if (!current) throw new Error('项目不存在');
  const title = patch.title === undefined ? current.title : String(patch.title).trim().slice(0, 100);
  if (!title) throw new Error('请输入项目名称');
  if (patch.defaultEnvMode && !['local', 'worktree'].includes(patch.defaultEnvMode)) throw new Error('无效的项目环境');
  if (patch.scripts && (!Array.isArray(patch.scripts) || patch.scripts.some(script =>
    !script || typeof script.id !== 'string' || typeof script.name !== 'string' || typeof script.command !== 'string' || !script.command.trim()))) {
    throw new Error('请填写脚本名称和命令');
  }
  const next = { ...current, ...patch, title };
  db.sqlite.prepare(`UPDATE v2_projects SET title=?,default_env_mode=?,auto_pull=?,start_from_origin=?,default_member_id=?,
    default_model_json=?,scripts_json=?,icon_json=?,pinned=?,archived=?,updated_at=? WHERE id=?`)
    .run(title, next.defaultEnvMode, Number(next.autoPull), Number(next.startFromOrigin), next.defaultMemberId,
      next.defaultModel ? JSON.stringify(next.defaultModel) : null, JSON.stringify(next.scripts),
      next.icon ? JSON.stringify(next.icon) : null, Number(next.pinned), Number(next.archived), new Date().toISOString(), id);
  return getProject(db, id)!;
}
export function deleteProject(db: DuolaWorkDatabase, id: string) {
  if (id === 'default') throw new Error('通用项目始终保留');
  db.inTransaction(() => {
    db.sqlite.prepare("UPDATE v2_threads SET project_id='default' WHERE project_id=?").run(id);
    db.sqlite.prepare('DELETE FROM v2_projects WHERE id=?').run(id);
  });
}
