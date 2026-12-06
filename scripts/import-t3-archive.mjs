#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const options={dryRun:false};
for(let i=2;i<process.argv.length;i++){
 const key=process.argv[i];
 if(key==='--dry-run')options.dryRun=true;
 else if(['--source','--target','--project','--thread','--source-id','--project-id'].includes(key)&&process.argv[i+1])options[key.slice(2)]=process.argv[++i];
 else throw Error('用法：node scripts/import-t3-archive.mjs --source <导出目录/JSON/SQLite> [--project <源项目>] [--thread <源线程>] [--project-id <目标分组>] [--dry-run | --target <目标 SQLite>]');
}
if(!options.source)throw Error('必须指定 --source；导入不会自动读取或更改 T3 配置');
const source=await fs.realpath(options.source);const stat=await fs.stat(source);const now=new Date().toISOString();
const hash=value=>createHash('sha256').update(value).digest('hex');
const namespace=String(options['source-id']||'t3');
const text=value=>typeof value==='string'?value:typeof value?.text==='string'?value.text:Array.isArray(value)?value.map(text).filter(Boolean).join('\n'):'';
let records=[];let sourceFormat='json';
function accept(thread){return(!options.thread||String(thread.id??thread.threadId??thread.thread_id)===options.thread)&&(!options.project||[thread.projectId,thread.project_id,thread.projectTitle].includes(options.project));}
function normalize(thread){
 const id=String(thread.id??thread.threadId??thread.thread_id??'');if(!id)throw Error('导出线程缺少稳定 id');
 const messages=thread.messages??[];if(!Array.isArray(messages))throw Error('线程 messages 必须是数组');
 return {id,title:String(thread.title??thread.name??'T3 历史对话'),projectId:String(options['project-id']??thread.projectTitle??thread.projectId??thread.project_id??'T3 历史'),
  createdAt:String(thread.createdAt??thread.created_at??''),messages:messages.map((m,i)=>({id:String(m.id??m.message_id??i),
   author:String(m.role??m.author??m.authorName??'assistant'),body:text(m.text??m.body??m.content),createdAt:String(m.createdAt??m.created_at??'')})).filter(m=>m.body.trim())};
}
if(stat.isFile()&&/\.(?:sqlite3?|db)$/i.test(source)){
 sourceFormat='sqlite';const db=new DatabaseSync(source,{readOnly:true});
 try{
  const exists=name=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const modern=exists('orchestration_v2_projection_messages')&&Number(db.prepare('SELECT count(*) AS n FROM orchestration_v2_projection_messages').get().n)>0;
  const threadTable=modern?'orchestration_v2_projection_threads':'projection_threads';
  const messageTable=modern?'orchestration_v2_projection_messages':'projection_thread_messages';
  if(!exists(threadTable)||!exists(messageTable))throw Error('未识别 T3 projection 表，请提供 T3 导出 JSON 或受支持的 statev2.sqlite');
  const projectNames=new Map(exists('projection_projects')?db.prepare('SELECT project_id,title FROM projection_projects').all().map(row=>[row.project_id,row.title]):[]);
  for(const thread of db.prepare('SELECT thread_id,project_id,title,created_at FROM '+threadTable+' WHERE deleted_at IS NULL').iterate()){
   const item={...thread,id:thread.thread_id,projectId:thread.project_id,projectTitle:projectNames.get(thread.project_id)};if(!accept(item))continue;
   const rows=db.prepare('SELECT * FROM '+messageTable+' WHERE thread_id=? ORDER BY created_at,message_id').all(thread.thread_id);
   item.messages=rows.map(row=>{let payload={};if(modern)try{payload=JSON.parse(row.payload_json);}catch{throw Error('源消息 JSON 无效：'+row.message_id);}
    return {id:row.message_id,role:row.role,text:modern?text(payload.text??payload.content??row.search_text):row.text,created_at:row.created_at};});
   records.push(normalize(item));
  }
 }finally{db.close();}
}else{
 const files=stat.isDirectory()?[...(await fs.readdir(source,{withFileTypes:true})).filter(entry=>entry.isFile()&&/\.jsonl?$/i.test(entry.name)).map(entry=>path.join(source,entry.name)),
  ...await fs.readdir(path.join(source,'threads'),{withFileTypes:true}).then(entries=>entries.filter(entry=>entry.isFile()&&/\.json$/i.test(entry.name)).map(entry=>path.join(source,'threads',entry.name))).catch(()=>[])]:[source];
 for(const file of files){const raw=await fs.readFile(file,'utf8');const json=file.endsWith('.jsonl')?raw.split('\n').filter(line=>line.trim()).map(line=>JSON.parse(line)):JSON.parse(raw);
  const threads=Array.isArray(json)?json:Array.isArray(json.threads)?json.threads:json.messages?[json]:[];
  for(const thread of threads)if(accept(thread))records.push(normalize(thread));
 }
}
const unique=new Map();for(const record of records){if(unique.has(record.id))throw Error('导出含重复线程 id：'+record.id);unique.set(record.id,record);}
records=[...unique.values()];if(!records.length)throw Error('没有符合筛选条件的线程；请检查 --project / --thread 或导出格式');
const report={sourceFormat,threads:records.length,messages:records.reduce((n,record)=>n+record.messages.length,0),projects:[...new Set(records.map(record=>record.projectId))],dryRun:options.dryRun,
 note:'仅导入消息文本为只读归档；不迁移账号、密钥、运行状态、附件文件或 CLI 原生会话。源 SQLite 始终以 readOnly 打开。'};
if(options.dryRun){console.log(JSON.stringify(report,null,2));process.exit(0);}
if(!options.target)throw Error('实际导入必须显式指定 --target，建议先对隔离目标运行 --dry-run');
const target=path.resolve(options.target);const canonicalTarget=await fs.realpath(target).catch(async()=>path.join(await fs.realpath(path.dirname(target)),path.basename(target)));
if(canonicalTarget===source||stat.isDirectory()&&(canonicalTarget===source||canonicalTarget.startsWith(source+path.sep)))throw Error('目标不能是源 SQLite 或源导出目录内的文件');
try{const lock=JSON.parse(await fs.readFile(target+'.server.lock','utf8'));const pid=typeof lock==='number'?lock:lock.pid;if(pid){try{process.kill(Number(pid),0);throw Error('目标后台正在运行，请使用隔离目标，或优雅停止后导入');}catch(error){if(error.code!=='ESRCH')throw error;}}}catch(error){if(error.code!=='ENOENT')throw error;}
let Database;
try{({DuolaWorkDatabase:Database}=await import(pathToFileURL(path.resolve(import.meta.dirname,'../dist/server/app.mjs')).href));}catch{throw Error('请先在项目根目录运行 npm run build');}
if(!Database)throw Error('构建版本不支持归档导入，请先运行 npm run build');
const db=new Database(target);let imported=0,updated=0,unchanged=0;
try{db.inTransaction(()=>{
 for(const thread of records){const key=namespace+':'+thread.id;const id='archive_'+hash(key).slice(0,32);const contentSha=hash(JSON.stringify(thread));
  const previous=db.sqlite.prepare('SELECT source_json FROM v2_archives WHERE source_key=?').get(key);
  if(previous&&JSON.parse(previous.source_json).contentSha===contentSha){unchanged++;continue;}
  db.sqlite.prepare(`INSERT INTO v2_archives(id,source_key,project_id,title,source_json,created_at,imported_at) VALUES(?,?,?,?,?,?,?)
   ON CONFLICT(source_key) DO UPDATE SET project_id=excluded.project_id,title=excluded.title,source_json=excluded.source_json,imported_at=excluded.imported_at`)
   .run(id,key,thread.projectId,thread.title,JSON.stringify({format:sourceFormat,sourceThreadId:thread.id,contentSha}),thread.createdAt,now);
  db.sqlite.prepare('DELETE FROM v2_archive_messages WHERE archive_id=?').run(id);
  const insert=db.sqlite.prepare('INSERT INTO v2_archive_messages(id,archive_id,seq,author,body,created_at) VALUES(?,?,?,?,?,?)');
  thread.messages.forEach((message,index)=>insert.run('archmsg_'+hash(key+':'+message.id).slice(0,32),id,index+1,message.author,message.body,message.createdAt));
  if(previous)updated++;else imported++;
 }
});}finally{db.close();}
console.log(JSON.stringify({...report,target,imported,updated,unchanged},null,2));
