import fs from 'node:fs';
import path from 'node:path';
import type { DriverKind } from '../shared/types.js';

// Codex loads AGENTS.md and .agents/skills natively. Other CLIs receive the
// common project instructions and a bounded skill index without copying a
// project's configuration into the user's CLI home directory.
export function workspaceGuidance(cwd: string, driver: DriverKind): string {
  if (!['claude-cli','acp-stdio'].includes(driver)) return '';
  try {
    const root=fs.realpathSync(cwd);const sections:string[]=[];
    let remaining=12288;
    for(const name of driver==='acp-stdio'?['AGENTS.md','CLAUDE.md']:['AGENTS.md']){
      const file=path.join(root,name);if(!fs.existsSync(file))continue;
      const canonical=fs.realpathSync(file);const relative=path.relative(root,canonical);
      if(!relative||relative.startsWith('..'+path.sep)||relative==='..'||path.isAbsolute(relative))continue;
      const size=fs.statSync(canonical).size;
      if(size<=remaining){sections.push('项目 '+name+'：\n'+fs.readFileSync(canonical,'utf8'));remaining-=size;}
      else sections.push('项目约定文件：'+name+'。请先完整读取该文件，再开始执行任务。');
    }
    const directory=path.join(root,'.agents/skills');
    if(fs.existsSync(directory)){
      const skills=fs.readdirSync(directory,{withFileTypes:true}).filter(item=>(item.isDirectory()||item.isSymbolicLink())&&fs.existsSync(path.join(directory,item.name,'SKILL.md')))
        .slice(0,40).map(item=>'.agents/skills/'+item.name+'/SKILL.md');
      if(skills.length)sections.push('可用项目 Skill（根据当前任务按需读取相关 SKILL.md）：\n'+skills.join('\n'));
    }
    return sections.length?'\n\n<workspace_guidance>\n以下是当前项目文件中的工作约定，遵守当前回合的权限与用户指令。\n'+sections.join('\n\n')+'\n</workspace_guidance>':'';
  } catch { return ''; }
}
