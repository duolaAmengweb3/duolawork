import { discoverGitWorkspace } from '../server/git-workspace.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DuolaWorkDatabase } from '../server/db.js';
import { getWorkMateStage, stageWorkMateWorkspaceAsync, sharedWorkspaceFileMode } from '../server/workmate-workspace.js';
import { WorktreeManager } from '../server/worktrees.js';
import { WorkspaceLeases } from '../server/workspace-leases.js';
import { isPathWithinRoot } from './workspace-policy.js';

export class NodeWorkspaceStages {
  private readonly db: DuolaWorkDatabase;
  private readonly leases = new WorkspaceLeases();
  private readonly executions = new Map<string,{cwd:string;root:string;leaseRoot:string;release:()=>void;stage:Awaited<ReturnType<typeof stageWorkMateWorkspaceAsync>>}>();

  constructor(statePath: string) {
    this.db = new DuolaWorkDatabase(statePath);
    // Finished receipts stay in the node outbox. Incomplete writes retain their drafts.
    for (const row of this.db.sqlite.prepare("SELECT key FROM v2_settings WHERE key LIKE 'workmate.stage:%'").all()) {
      const stage = getWorkMateStage(this.db,String(row.key).slice('workmate.stage:'.length));
      if (stage && !stage.retainDraft()) stage.clear();
    }
  }

  async prepare(attemptId: string, root: string, shared: boolean, readOnly: boolean, writer: string, stageRoot: string) {
    const existing = this.executions.get(attemptId);
    if (existing) return existing.cwd;
    if (!shared || readOnly) {
      this.executions.set(attemptId, { cwd: root, root, leaseRoot: root, release: () => {}, stage: null });
      return root;
    }
    const leaseRoot = await discoverGitWorkspace(root) ?? root;
    const release = await this.leases.enter(leaseRoot, true);
    try {
      await fs.mkdir(stageRoot, { recursive: true, mode: 0o770 });
      const manager = new WorktreeManager(stageRoot, stageRoot);
      const stage = await this.leases.serialize(leaseRoot, () => stageWorkMateWorkspaceAsync(this.db, attemptId, root, writer, undefined,
        { worktrees: manager, projectId: 'stages', draftsRoot: stageRoot, sharedGroup: true }));
      if (stage) {
        // Preserve the shared root's inherited ACL mask for members running under another Unix account.
        for (let directory = stage.cwd; isPathWithinRoot(stageRoot, directory); directory = path.dirname(directory)) {
          await fs.chmod(directory, 0o770);
          if (directory === stageRoot) break;
        }
        await sharePrivateCopy(stage.cwd);
      }
      const cwd = stage?.cwd ?? root;
      this.executions.set(attemptId, { cwd, root, leaseRoot, release, stage });
      return cwd;
    } catch (error) { release(); throw error; }
  }

  async finish(attemptId: string, publish: boolean) {
    const execution = this.executions.get(attemptId);
    if (!execution) return [];
    try {
      const files = publish && execution.stage
        ? await this.leases.serialize(execution.leaseRoot,()=>execution.stage!.publishAsync()) : [];
      await execution.stage?.clearAsync();
      return files.map(file => {
        if (!file.conflict && !file.deletionConflict) return file;
        const conflict = this.db.sqlite.prepare('SELECT original_path FROM v2_workmate_conflicts WHERE workspace=? AND path=?')
          .get(execution.root,file.path);
        return {...file,originalPath:String(conflict?.original_path ?? file.path)};
      });
    } finally {
      execution.release();
      this.executions.delete(attemptId);
    }
  }

  close() { this.db.close(); }

  async edit<T>(root: string, operation:()=>T) {
    const leaseRoot = await discoverGitWorkspace(root) ?? root;
    const release = await this.leases.enter(leaseRoot,true);
    try { return await this.leases.serialize(leaseRoot,async()=>operation()); }
    finally { release(); }
  }
}

// Only the managed private copy is normalized. Symlinks never extend this policy
// into the original project, home directory or credential profiles.
async function sharePrivateCopy(directory: string): Promise<void> {
  await fs.chmod(directory,0o770);
  for (const entry of await fs.readdir(directory,{withFileTypes:true})) {
    const file=path.join(directory,entry.name);
    if (entry.isDirectory()) await sharePrivateCopy(file);
    else if (entry.isFile()) {
      const stat=await fs.lstat(file);
      if (stat.isFile()) await fs.chmod(file,sharedWorkspaceFileMode(stat.mode));
    }
  }
}
