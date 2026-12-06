import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
const exec=promisify(execFile);

async function verifyAndroidArtifact(entry){
 const sdk=process.env.ANDROID_HOME||process.env.ANDROID_SDK_ROOT||path.join(os.homedir(),'Library/Android/sdk');
 const versions=await fs.readdir(path.join(sdk,'build-tools'));const version=versions.includes('35.0.0')?'35.0.0':versions.sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).at(-1);
 const tools=path.join(sdk,'build-tools',version);const java=process.env.JAVA_HOME||'/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home';
 const env={...process.env,JAVA_HOME:java,PATH:path.join(java,'bin')+':'+process.env.PATH};
 const {stdout:certificate}=await exec(path.join(tools,'apksigner'),['verify','--print-certs',entry.apkPath],{env});
 const signer=/Signer #1 certificate SHA-256 digest:\s*([a-fA-F0-9]{64})/.exec(certificate)?.[1]?.toLowerCase();
 if(signer!==entry.manifest.signerSha256)throw Error('APK 实际签名与更新清单不一致');
 const {stdout:badging}=await exec(path.join(tools,'aapt'),['dump','badging',entry.apkPath],{env});
 const pkg=/package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/.exec(badging);
 if(!pkg||pkg[1]!==entry.manifest.applicationId||Number(pkg[2])!==entry.manifest.versionCode||pkg[3]!==entry.manifest.versionName||badging.includes('application-debuggable'))throw Error('APK 包名、版本或发布类型不匹配');
}

export async function publishAndroidRelease({sourceDir,targetDir,verify=verifyAndroidArtifact}){
 const {MobileReleaseStore}=await import(pathToFileURL(path.resolve(import.meta.dirname,'../dist/server/app.mjs')).href);
 if(!MobileReleaseStore)throw Error('请先运行 npm run build');
 const source=new MobileReleaseStore([path.resolve(sourceDir)]).getRelease('android');if(!source?.apkPath)throw Error('源更新清单或 APK 校验失败');
 await verify(source);
 const directory=path.join(path.resolve(targetDir),'android');await fs.mkdir(directory,{recursive:true});
 const previous=new MobileReleaseStore([path.resolve(targetDir)]).getRelease('android');
 if(previous){
  if(previous.manifest.signerSha256!==source.manifest.signerSha256)throw Error('签名发生变化，无法覆盖现有手机安装');
  if(previous.manifest.versionCode>source.manifest.versionCode)throw Error('不能发布低于当前更新源的版本');
  if(previous.manifest.versionCode===source.manifest.versionCode){
   if(previous.manifest.sha256!==source.manifest.sha256)throw Error('同一版本号已有不同 APK，请增加 versionCode');
   return {published:false,unchanged:true,versionName:source.manifest.versionName,targetDir:path.resolve(targetDir)};
  }
 }
 const fileName='DuolaWork-android-'+source.manifest.versionName+'-'+source.manifest.sha256.slice(0,12)+'.apk';
 const manifest={...source.manifest,fileName};const manifestPath=path.join(directory,'latest.json');const old=await fs.readFile(manifestPath).catch(()=>null);
 const temporary=path.join(directory,'.publish-'+randomUUID());const temporaryManifest=temporary+'.json';let changed=false;
 try{
  await fs.copyFile(source.apkPath,temporary);await fs.rename(temporary,path.join(directory,fileName));
  await fs.writeFile(temporaryManifest,JSON.stringify(manifest,null,2)+'\n');await fs.rename(temporaryManifest,manifestPath);changed=true;
  const actual=new MobileReleaseStore([path.resolve(targetDir)]).getRelease('android');
  if(actual?.manifest.sha256!==manifest.sha256||actual.manifest.versionCode!==manifest.versionCode)throw Error('发布后回读校验失败');
  return {published:true,versionName:manifest.versionName,versionCode:manifest.versionCode,sha256:manifest.sha256,targetDir:path.resolve(targetDir)};
 }catch(error){
  if(changed){if(old){await fs.writeFile(temporaryManifest,old);await fs.rename(temporaryManifest,manifestPath);}else await fs.rm(manifestPath,{force:true});}
  throw error;
 }finally{await fs.rm(temporary,{force:true});await fs.rm(temporaryManifest,{force:true});}
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
 let sourceDir=path.resolve(import.meta.dirname,'../release/mobile-releases');let targetDir=process.env.DUOLAWORK_MOBILE_RELEASES_DIR||path.join(os.homedir(),'.config/agent-hub/mobile-releases');
 for(let i=2;i<process.argv.length;i++){if(process.argv[i]==='--source'&&process.argv[i+1])sourceDir=process.argv[++i];else if(process.argv[i]==='--target'&&process.argv[i+1])targetDir=process.argv[++i];else throw Error('用法：node scripts/publish-mobile-release.mjs [--source <构建更新源>] [--target <运行工作台更新源>]');}
 console.log(JSON.stringify(await publishAndroidRelease({sourceDir,targetDir}),null,2));
}
