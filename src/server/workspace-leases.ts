// A direct writer excludes snapshots until its final writes have settled. Staged
// writers can run concurrently, while snapshot construction and publication serialize.
export class WorkspaceLeases {
  private readonly active = new Map<string,{direct:boolean;count:number;done:Promise<void>;resolve:()=>void}>();
  private readonly locks = new Map<string, Promise<void>>();

  async enter(root: string, staged: boolean) {
    for (;;) {
      const existing = this.active.get(root);
      if (!existing || staged && !existing.direct) break;
      await existing.done;
    }
    let state = this.active.get(root);
    if (!state) {
      let resolve!:()=>void;
      const done = new Promise<void>(finish=>{resolve=finish;});
      state = {direct:!staged,count:0,done,resolve};
      this.active.set(root,state);
    }
    state.count++;
    const lease = state;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--lease.count===0) {
        this.active.delete(root);
        lease.resolve();
      }
    };
  }

  async serialize<T>(root: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(root) ?? Promise.resolve();
    let release!: () => void;
    const lock = new Promise<void>(resolve => { release = resolve; });
    const queued = previous.then(() => lock);
    this.locks.set(root, queued);
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (this.locks.get(root) === queued) this.locks.delete(root);
    }
  }
}
