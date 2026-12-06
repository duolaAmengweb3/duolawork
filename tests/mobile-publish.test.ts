import assert from'node:assert/strict';import fs from'node:fs/promises';import os from'node:os';import path from'node:path';import{createHash}from'node:crypto';import test from'node:test';
import{publishAndroidRelease}from'../scripts/publish-mobile-release.mjs';
test('Publishing a mobile feed uses immutable files, reads back integrity and rejects signer changes, downgrades and reused version codes',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'dw-feed-publish-'));const source=path.join(root,'source'),target=path.join(root,'target');
 async function seed(versionCode:number,signer='a'.repeat(64),bytes='APK fixture '+versionCode){await fs.mkdir(path.join(source,'android'),{recursive:true});const data=Buffer.from(bytes);await fs.writeFile(path.join(source,'android','fixture.apk'),data);
  await fs.writeFile(path.join(source,'android','latest.json'),JSON.stringify({platform:'android',applicationId:'com.duolawork.mobile',versionCode,versionName:'4.0.'+versionCode,minVersionCode:1,fileName:'fixture.apk',sizeBytes:data.length,sha256:createHash('sha256').update(data).digest('hex'),signerSha256:signer,publishedAt:new Date().toISOString(),notes:'Fixture'}));}
 const publish=()=>publishAndroidRelease({sourceDir:source,targetDir:target,verify:async()=>{}});
 try{await seed(16);assert.equal((await publish()).published,true);assert.equal((await publish()).unchanged,true);
  const original=await fs.readFile(path.join(target,'android','latest.json'),'utf8');const saved=JSON.parse(original);assert.notEqual(saved.fileName,'fixture.apk');assert.ok(await fs.stat(path.join(target,'android',saved.fileName)));
  await seed(15);await assert.rejects(publish(),/低于/);await seed(17,'b'.repeat(64));await assert.rejects(publish(),/签名/);await seed(16,'a'.repeat(64),'changed artifact');await assert.rejects(publish(),/同一版本号/);
  assert.equal(await fs.readFile(path.join(target,'android','latest.json'),'utf8'),original);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
