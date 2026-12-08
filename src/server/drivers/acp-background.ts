// ACP native tools can create work that outlives the prompt response. Track the
// runtime's tool records, rather than trying to infer completion from prose.
export class AcpBackgroundWork {
  private readonly names = new Map<string,string>();
  private readonly jobs = new Map<string,string>();
  public spawned = false;

  update(update: Record<string,any>) {
    const id = String(update.toolCallId ?? '');
    if (update.title) this.names.set(id,String(update.title).replace(/^Run\s+/i,''));
    const name = this.names.get(id);
    if (name !== 'invoke_subagent' && name !== 'manage_subagents' && update.sessionUpdate !== 'subagent_update') return;
    const records: Record<string,unknown>[] = [];
    const read = (value:unknown,depth=0) => {
      if (depth>7 || value===null) return;
      if (typeof value === 'string') {
        if (value.length>65536) return;
        for (const [open,close] of [['[',']'],['{','}']]) {
          const first=value.indexOf(open),last=value.lastIndexOf(close);
          if (first<0 || last<first) continue;
          try {read(JSON.parse(value.slice(first,last+1)),depth+1);} catch {}
        }
      } else if (Array.isArray(value)) value.forEach(item=>read(item,depth+1));
      else if (typeof value === 'object') {
        const record=value as Record<string,unknown>;
        if (typeof record.conversationId==='string') records.push(record);
        else Object.values(record).forEach(item=>read(item,depth+1));
      }
    };
    read(update.rawOutput);
    read(update.content);
    if (update.sessionUpdate === 'subagent_update') read(update);
    for (const record of records) {
      const state=String(record.state ?? record.status ?? (name==='invoke_subagent'?'running':'')).toLowerCase();
      if (!state) continue;
      this.spawned=true;
      this.jobs.set(String(record.conversationId),state);
    }
  }

  get pending() {
    return [...this.jobs.values()].some(state=>!['completed','done','failed','cancelled','canceled','aborted','error'].includes(state));
  }
}
