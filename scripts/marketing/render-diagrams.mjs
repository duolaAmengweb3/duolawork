// Rebuild the architecture / workflow source diagrams. Run from the repository root.
import fs from 'node:fs';
const output='docs/assets/architecture';fs.mkdirSync(output,{recursive:true});
for(const lang of ['zh','en'])for(const theme of ['light','dark']){
 const en=lang==='en',dark=theme==='dark';const ink=dark?'#eef2ff':'#06194a',muted=dark?'#b9c5de':'#526079',bg=dark?'#0c1733':'#ffffff',panel=dark?'#142347':'#f4f6fa',stroke=dark?'#3b4e76':'#d7dfec',yellow='#fdd628';
 const text=(x,y,s,size=18,color=ink,weight=500)=>`<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}">${s.replaceAll('&','&amp;')}</text>`;
 const box=(x,y,w,h,title,lines,accent=false)=>`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${panel}" stroke="${stroke}"/>${accent?`<rect x="${x}" y="${y}" width="5" height="${h}" rx="2" fill="${yellow}"/>`:''}${text(x+24,y+36,title,20,ink,650)}${lines.map((l,i)=>text(x+24,y+69+i*26,l,15,muted)).join('')}`;
 const line=(x,y,a,b)=>`<path d="M${x} ${y} L${a} ${b}" fill="none" stroke="${muted}" stroke-width="2" marker-end="url(#arrow)"/>`;
 const wrap=(h,body)=>`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="${h}" viewBox="0 0 1280 ${h}"><defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L8 4L0 8Z" fill="${muted}"/></marker></defs><rect width="1280" height="${h}" rx="16" fill="${bg}"/><g font-family="Inter,-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,Microsoft YaHei,sans-serif">${body}</g></svg>\n`;
 let a=text(48,57,en?'DuolaWork · One project, across agents and hosts':'DuolaWork · 围绕项目连接 AI 与不同宿主',30,ink,720)+text(48,89,en?'4.4 architecture · local or self-hosted control plane':'4.4 架构 · 本机运行，或连接自托管服务',16,muted);
 a+=box(48,133,300,120,en?'Desktop / browser':'桌面端 / 浏览器',[en?'Main ↔ WorkMate conversations':'主线 ↔ WorkMate 独立会话',en?'Docs · tasks · delivery reader':'文档 · 任务 · 交付阅读器'],true);
 a+=box(48,283,300,120,en?'Android companion':'Android 伴生端',[en?'Connect to your own service':'连接自己的 DuolaWork 服务',en?'Sessions · notifications · updates':'会话 · 通知 · 更新']);
 a+=box(424,133,404,270,en?'Independent background daemon':'独立后台守护进程',[en?'Project state: SQLite + versioned files':'项目状态：SQLite + 版本文件',en?'WorkMate briefs · Preset Mates · routing':'协作卡 · 预设管家 · 会话调度',en?'Direct workspace · Git worktrees · SHA-256':'绑定目录直跑 · Worktree · SHA-256 防撞',en?'Playwright browser · PTY terminal · CI':'Playwright 浏览器 · PTY 终端 · CI',en?'Schedules · live ACP progress stream':'定时任务 · ACP 实时进度播报'],true);
 a+=box(904,133,328,120,en?'Mac · local native CLIs':'Mac · 本机原生 CLI',[en?'Codex · Claude Code · Gemini':'Codex · Claude Code · Gemini',en?'Local folder / account / session':'本机目录、账号与原生会话']);
 a+=box(904,283,328,120,en?'VPS · execution node':'VPS · 执行节点',[en?'Outbound node connection':'节点主动向服务建立连接',en?'Separate host folders / accounts':'独立的宿主目录与账号']);
 a+=line(348,190,424,190)+line(348,344,424,344)+line(828,190,904,190)+line(828,344,904,344);
 a+=box(424,468,404,119,en?'DuolaBase · optional connection':'DuolaBase · 按需连接',[en?'Connectors · Vault proxy · experience':'连接器 · Vault 代理 · 经验',en?'Separate service and authorization':'独立服务与授权']);a+=line(625,403,625,468);
 a+=text(48,625,en?'Desktop window can close while the daemon continues. Host bindings remain separate.':'桌面窗口关闭后，后台仍可继续执行。各宿主的目录与原生会话分别保存。',16,muted);
 fs.writeFileSync(`${output}/duolawork-architecture-${theme}${en?'.en':''}.svg`,wrap(664,a));
 let w=text(48,57,en?'From a decision to a traceable delivery':'从一个决定，到可以继续使用的交付',30,ink,720)+text(48,89,en?'4.4 workflow · conversation roles can switch':'4.4 工作流 · 主线与副驾可按任务交换角色',16,muted);
 const titles=en?['Main: set direction','WorkMate: execute','Workspace & versions','Deliver & review']:['主线：定目标与边界','副驾：推进执行','目录直跑与版本保护','交付与验收'];
 const lines=en?[['Intent · shared brief','Forward quote or task'],['Native CLI + Playwright','Live progress stays here'],['Direct folder + worktrees','SHA-256 conflict copies'],['Return reviewed results','Diff & fingerprint checks']]:[['意图 · 共享协作卡','引用转发或派发任务'],['原生 CLI 与内置浏览器','执行细节留在副驾会话'],['绑定目录直跑与 Worktree','冲突保留完整双版本'],['关键结论回到主线','差异与指纹复核留下']];
 for(let i=0;i<4;i++){const x=48+i*310;w+=box(x,144,254,144,titles[i],lines[i],i===0||i===3);if(i<3)w+=line(x+254,216,x+306,216);}
 w+=`<path d="M1105 304V354H174V304" fill="none" stroke="${muted}" stroke-width="2" marker-end="url(#arrow)"/>`;
 w+=text(397,391,en?'Review the actual result. Decide the next step.':'验收实际产物，再决定下一步。',20,ink,650)+text(48,445,en?'Shared project assets do not imply shared private reasoning. Reviews and handoffs are explicit.':'共享项目资料不等于共享私有思考；检查、验收与交接都有明确触发和来源。',16,muted);
 fs.writeFileSync(`${output}/duolawork-workflow-${theme}${en?'.en':''}.svg`,wrap(480,w));
}
console.log('8 architecture / workflow SVGs generated.');
