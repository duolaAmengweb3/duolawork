import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildEnrichedPath, resolveLocalProxyEnv } from './drivers/codex-driver.js';
import { redactSecrets } from './drivers/types.js';

export type GitHubExecutor = (cwd: string, args: string[], signal?:AbortSignal) => Promise<string>;
export const runGitHub: GitHubExecutor = (cwd,args,signal) => new Promise((resolve,reject) => {
  const cliEnv = resolveLocalProxyEnv();
  delete cliEnv.ELECTRON_RUN_AS_NODE;
  execFile('gh',args,{cwd,env:{...cliEnv,PATH:buildEnrichedPath(),GH_PROMPT_DISABLED:'1'},
    encoding:'utf8',timeout:60_000,maxBuffer:8*1024*1024,signal},(error,stdout,stderr)=>{
    if(error)reject(new Error(redactSecrets(stderr || error.message,2000)));
    else resolve(stdout);
  });
});
export const githubError = (statusCode:number,message:string) => Object.assign(new Error(message),{statusCode});
export function repositoryName(value:unknown) {
  if(typeof value!=='string'||! /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value))throw githubError(400,'请输入 owner/repository 格式的仓库名称');
  return value;
}
export function githubNumber(value:unknown) {
  const number=Number(value);
  if(!Number.isSafeInteger(number)||number<=0)throw githubError(400,'请输入有效的编号');
  return number;
}
export function githubText(value:unknown,max=65000) {
  if(typeof value!=='string'||value.includes('\0')||value.length>max)throw githubError(400,'文本为空、过长或格式无效');
  return redactSecrets(value,Infinity);
}
export async function withGitHubInput<T>(content:string,operation:(file:string)=>Promise<T>) {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'dw-github-'));
  const file=path.join(directory,'body');
  try {await fs.writeFile(file,content,{mode:0o600});return await operation(file);}
  finally {await fs.rm(directory,{recursive:true,force:true});}
}
export function parseGitHubJson(text:string):any {
  const data=JSON.parse(text);
  if(data.errors?.length)throw new Error(redactSecrets(data.errors.map((error:any)=>error.message).join('\n')));
  return data;
}
export async function resolveRepository(run:GitHubExecutor,cwd:string,input?:unknown) {
  if(input)return repositoryName(input);
  return repositoryName(parseGitHubJson(await run(cwd,['repo','view','--json','nameWithOwner'])).nameWithOwner);
}
export function githubUrl(text:string,repository:string,kind:'pull'|'issues') {
  const escaped=repository.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const match=new RegExp('https://github\\.com/'+escaped+'/'+kind+'/(\\d+)').exec(text);
  if(!match)throw new Error('GitHub 未返回创建结果，请先检查仓库，避免重复创建');
  return {url:match[0],number:Number(match[1])};
}
