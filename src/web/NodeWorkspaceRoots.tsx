import { useState } from 'react';
import type { ExecutionNodeRecord } from '../shared/types.js';
import { Button } from './components/ui/button.js';
import { useI18n } from './lib/i18n.js';

export function NodeWorkspaceRoots({node}:{node:ExecutionNodeRecord}) {
  const { L }=useI18n();
  const [open,setOpen]=useState(false);
  const [roots,setRoots]=useState((node.capabilities.allowedWorkspaceRoots??[]).join('\n'));
  const [enabled,setEnabled]=useState(node.capabilities.allowWorkspaceBrowse??false);
  const [saving,setSaving]=useState(false);
  const [message,setMessage]=useState('');
  const save=async()=> {
    setSaving(true);setMessage('');
    try {
      const response=await fetch('/api/v2/nodes/'+encodeURIComponent(node.id)+'/workspace-roots',{
        method:'PATCH',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({allowWorkspaceBrowse:enabled,allowedWorkspaceRoots:roots.split('\n').map(root=>root.trim()).filter(Boolean)})
      });
      const result=await response.json();
      if(!response.ok)throw new Error(result.message||result.error||L('保存失败','Could not save'));
      setRoots(result.allowedWorkspaceRoots.join('\n'));
      setMessage(L('已保存，下次选择目录立即生效。','Saved. Available in the workspace picker now.'));
    } catch(error) {setMessage((error as Error).message);}
    finally {setSaving(false);}
  };
  return <div className="space-y-2">
    <Button type="button" variant="ghost" size="xs" onClick={()=>setOpen(value=>!value)} aria-expanded={open}>
      {L('项目根目录','Workspace roots')} · {node.capabilities.allowedWorkspaceRoots?.length??0}
    </Button>
    {open&&<div className="space-y-2 rounded-lg bg-muted/50 p-3">
      <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={enabled} disabled={saving} onChange={event=>setEnabled(event.target.checked)}/>{L('允许选择项目目录','Allow workspace selection')}</label>
      <label className="block space-y-1"><span>{L('每行一个项目根目录','One project root per line')}</span>
        <textarea className="min-h-20 w-full rounded-md border border-border bg-background p-2 font-mono" value={roots}
          disabled={saving} onChange={event=>setRoots(event.target.value)} aria-label={L('开放项目根目录','Allowed workspace roots')}/>
      </label>
      <Button type="button" variant="outline" size="sm" disabled={saving||node.status!=='online'} onClick={()=>void save()}>{saving?L('正在保存…','Saving…'):L('保存','Save')}</Button>
      {message&&<p role="status" className="m-0 break-words text-muted-foreground">{message}</p>}
    </div>}
  </div>;
}
