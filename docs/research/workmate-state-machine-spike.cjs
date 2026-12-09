const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
// Research-only feasibility checks. Pass the extracted xstate package directory.
const packageRoot=process.argv[2];
if(!packageRoot)throw Error('Usage: node workmate-state-machine-spike.cjs /absolute/path/to/extracted/xstate/package');
const meta=JSON.parse(fs.readFileSync(path.join(packageRoot,'package.json')));
const {createMachine,initialTransition,transition}=require(path.resolve(packageRoot));
const tests=[]; const check=(name,fn)=>{fn();tests.push({name,passed:true});};
const machine=createMachine({id:'delivery',initial:'queued',context:{version:2,attempt:'attempt-2',epoch:7},states:{
 queued:{on:{SEND:'dispatching',SUPERSEDE:'superseded'}},
 dispatching:{on:{PROVIDER_ACK:'delivered',ACK_LOST:'unknown',SUPERSEDE:'superseded'}},
 unknown:{on:{RECONCILE_ACK:'delivered',SUPERSEDE:'superseded'}},
 delivered:{on:{ADOPT:{target:'adopted',guard:({context,event})=>event.version===context.version&&event.attempt===context.attempt&&event.epoch===context.epoch},SUPERSEDE:'superseded'}},
 adopted:{type:'final'},superseded:{type:'final'}
}});
const step=(s,event)=>transition(machine,s,event)[0];
let [queued,actions]=initialTransition(machine);
check('pure initialization has no external effects',()=>assert.equal(actions.length,0));
check('adoption cannot precede provider delivery',()=>assert.equal(step(queued,{type:'ADOPT',version:2,attempt:'attempt-2',epoch:7}).value,'queued'));
const sending=step(queued,{type:'SEND'}),delivered=step(sending,{type:'PROVIDER_ACK'});
check('provider receipt is not semantic adoption',()=>assert.equal(delivered.value,'delivered'));
for(const [label,fields] of [['old task version',{version:1}],['old attempt',{attempt:'attempt-1'}],['old session epoch',{epoch:6}]])check('reject '+label,()=>assert.equal(step(delivered,{type:'ADOPT',version:2,attempt:'attempt-2',epoch:7,...fields}).value,'delivered'));
const restored=machine.resolveState(JSON.parse(JSON.stringify({value:delivered.value,context:delivered.context})));
check('serialized state restores without live actors',()=>assert.equal(restored.value,'delivered'));
const adopted=step(restored,{type:'ADOPT',version:2,attempt:'attempt-2',epoch:7});
check('matching structured receipt adopts exact version',()=>assert.equal(adopted.value,'adopted'));
check('late acknowledgements cannot revive superseded delivery',()=>assert.equal(step(step(sending,{type:'SUPERSEDE'}),{type:'PROVIDER_ACK'}).value,'superseded'));
const unknown=step(sending,{type:'ACK_LOST'});
check('missing acknowledgement remains unknown',()=>assert.equal(unknown.value,'unknown'));
check('unknown outcome cannot silently restart send',()=>assert.equal(step(unknown,{type:'SEND'}).value,'unknown'));
check('reconciliation may confirm existing operation',()=>assert.equal(step(unknown,{type:'RECONCILE_ACK'}).value,'delivered'));
const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE revisions(id TEXT PRIMARY KEY, version INTEGER);CREATE TABLE outbox(event_key TEXT UNIQUE, body TEXT); INSERT INTO revisions VALUES (\'task\',2);');
check('SQLite unique key deduplicates replayed messages',()=>{const q=db.prepare('INSERT OR IGNORE INTO outbox VALUES (?,?)');q.run('change-2','update');q.run('change-2','update');assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n,1);});
check('SQLite compare and swap rejects stale competing updates',()=>{const q=db.prepare('UPDATE revisions SET version=? WHERE id=? AND version=?');assert.equal(q.run(3,'task',2).changes,1);assert.equal(q.run(4,'task',2).changes,0);});db.close();
const report={checkedAt:new Date().toISOString(),node:process.version,electron:process.versions.electron??null,xstate:meta.version,tests:tests.length,passed:tests.filter(t=>t.passed).length,cases:tests,scope:'Isolated library and SQLite feasibility spike; not an integration or product acceptance test.'};
console.log(JSON.stringify(report,null,2));
