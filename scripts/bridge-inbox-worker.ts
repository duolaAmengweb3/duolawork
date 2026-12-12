/** Compatibility worker for an already-running daemon pending its normal idle upgrade.
 * It only consumes configured native replies. It never restores queues or dispatches models.
 * Exit successfully once the daemon exposes its built-in inbox receiver.
 */
import { parseArgs } from 'node:util';
import { DuolaWorkDatabase } from '../src/server/db.js';
import { BridgeInbox } from '../src/server/bridge-inbox.js';
import { RemoteBridgeDriver } from '../src/server/drivers/remote-bridge-driver.js';

const {values} = parseArgs({options:{db:{type:'string'},thread:{type:'string'},member:{type:'string'},
  channel:{type:'string'},since:{type:'string'},server:{type:'string',default:'http://127.0.0.1:8780'},once:{type:'boolean',default:false}}});
for (const name of ['db','thread','member','channel'] as const) if (!values[name]) throw new Error('Missing --'+name);
const db = new DuolaWorkDatabase(values.db!);
const driver = new RemoteBridgeDriver();
const inbox = new BridgeInbox(db, {
  getThread: id => db.sqlite.prepare('SELECT status FROM v2_threads WHERE id=?').get(id) as {status:string}|null
}, {getDriver: kind => {if (kind !== 'remote-bridge') throw new Error('Unsupported inbox driver'); return driver;}});
const existing = inbox.list(values.thread!).find(row=>row.memberId===values.member);
if (!existing || values.since !== undefined) {
  inbox.configure(values.thread!,{memberId:values.member!,channelId:values.channel!,enabled:true,since:values.since});
} else if (existing.channelId !== values.channel) {
  throw new Error('Inbox binding changed; refusing to restore an obsolete channel.');
}
let stopping = false;
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{stopping=true;inbox.stop();});
try {
  do {
    if (!inbox.list(values.thread!).find(row=>row.memberId===values.member)?.enabled) break;
    if (!values.once) {
      const active = await fetch(values.server+'/api/v2/threads/'+encodeURIComponent(values.thread!)+'/bridge-inbox',
        {signal:AbortSignal.timeout(1500)}).catch(()=>null);
      if (active?.ok) {
        console.log('Built-in inbox receiver active; compatibility worker handed over.');
        break;
      }
    }
    const delivered = await inbox.tick();
    const state = inbox.list(values.thread!)[0];
    // Older daemons have no inbox endpoint, but their normal no-op thread PATCH
    // emits thread.updated so open clients immediately reload the new messages.
    const refreshKey = 'bridge-inbox-ui-notify:'+values.thread;
    if (state?.lastDeliveredAt && db.getSetting<string|null>(refreshKey,null) !== state.lastDeliveredAt) {
      const refreshed = await fetch(values.server+'/api/v2/threads/'+encodeURIComponent(values.thread!), {
        method:'PATCH',headers:{'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(2500)
      }).catch(()=>null);
      if (refreshed?.ok) db.setSetting(refreshKey,state.lastDeliveredAt);
    }
    console.log(JSON.stringify({checkedAt:state?.lastCheckedAt,delivered,afterNumber:state?.afterNumber,error:state?.lastError}));
    if (values.once || stopping) break;
    await new Promise(resolve=>setTimeout(resolve,15000));
  } while (!stopping);
} finally { inbox.stop(); db.sqlite.close(); }
