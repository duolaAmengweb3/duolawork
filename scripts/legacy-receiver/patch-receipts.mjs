import { createHash } from 'node:crypto';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// The legacy receiver is shipped separately. Apply this overlay to a staged
// copy of the exact release, before switching its service program pointer.
const files = [
  {
    name: 'antigravity-cli-bridge.mjs',
    sha256: 'd9046c5b57f06ae0f3036c2f01d18a217f8de83d3a4c4f284dd58a99bda1ad98',
    changes: [
      ["import {recordNativeCompletion} from './native-completion.mjs';", `import {recordNativeCompletion} from './native-completion.mjs';
import {expandStopReply,recoverStoppedCliReply} from './managed-cli-reply.mjs';`],
      [' async readManagedPublicResult(', ` async readStoppedManagedPublicResult({memberId,sessionId,flight,completion,replyProtocol,attempts}){
  if(!uuid.test(sessionId||''))return null;
  return recoverStoppedCliReply({
   memberId,sessionId,flight,completion,replyProtocol,attempts,
   readFull:()=>latestCliInput(this.nativeDir,sessionId,{full:true}),
   readPrompt:nativeUserPrompt,decodeEnvelope:nativeReply
  });
 }
 async readManagedPublicResult(`],
      ['   const work=cliWorkForInput(input,flight.stepId,observed,{managedMemberId:r.memberId,channelId:flight.key,promptDigest,replyMode});', `   const matchWork=entry=>entry?.row.truncated_fields?.includes('content')?null:
    cliWorkForInput(input,flight.stepId,entry,{managedMemberId:r.memberId,channelId:flight.key,promptDigest,replyMode});
   let work=matchWork(observed);
   if(promptDigest)work=await expandStopReply({
    preview:observed,work,readFull:()=>latestCliInput(nativeDir,input.conversationId,{full:true}),matchWork
   });`]
    ]
  },
  {
    name: 'coding-manager.mjs',
    sha256: 'f5fd8a4bea0d9e34943163cd3a67cc22f9a68b1cc5fd88673e0a2cd716f7f5ad',
    changes: [
      [' async readManagedCliForeground(', ` async recoverEmptyCliStop(r,flight,native,sessionId,attempts){
  if(r.engine!=='antigravity-cli'||!native?.fullyIdle)return null;
  const reply=await this.workingHostFor(r).readStoppedManagedPublicResult({
   memberId:r.memberId,sessionId,flight,completion:native,attempts,
   replyProtocol:r.preparedWork?.[flight.stepId]?.replyProtocol
  });
  return r.inFlight===flight&&r.enabled?reply:null;
 }
 async readManagedCliForeground(`],
      ['    const reply=stoppedPublicReply(native,flight)||foreground;', `    const stopped=stoppedPublicReply(native,flight);
    const reply=stopped?.text?stopped:foreground||await this.recoverEmptyCliStop(r,flight,native,flight.workSessionId,4);`],
      ['   const flight=r.inFlight,native=currentNativeCompletion(observed,flight),reply=stoppedPublicReply(native,flight);', `   const flight=r.inFlight,native=currentNativeCompletion(observed,flight);
   let reply=stoppedPublicReply(native,flight);
   if(!replied&&native?.fullyIdle&&!reply?.text){
    reply=await this.recoverEmptyCliStop(r,flight,native,sessionId,9);
    if(reply?.text){
     const current=await client.api('/v2/self/conversation-state?turnId='+encodeURIComponent(first.stepId));
     if(['done','silent'].includes(current.status))return;
     if(r.inFlight!==flight||!r.enabled||!['ready','active'].includes(current.status))
      throw Error('原通知已变化，执行记录保留');
    }
   }`]
    ]
  }
];

const root = process.argv[2];
if (!root) throw new Error('Provide the staged legacy receiver root');
const local = path.join(path.resolve(root), 'local');
const updates = await Promise.all(files.map(async ({ name, sha256, changes }) => {
  const target = path.join(local, name);
  let source = await readFile(target, 'utf8');
  if (createHash('sha256').update(source).digest('hex') !== sha256) {
    throw new Error('Unsupported legacy receiver source ' + name);
  }
  for (const [before, after] of changes) {
    if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before)) {
      throw new Error('Patch location changed in ' + name);
    }
    source = source.replace(before, () => after);
  }
  return { target, source };
}));
await copyFile(new URL('./managed-cli-reply.mjs', import.meta.url), path.join(local, 'managed-cli-reply.mjs'));
await Promise.all(updates.map(({ target, source }) => writeFile(target, source)));
