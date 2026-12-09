import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DuolaWorkApp} from '../src/server/app.js';
import {unwrapConnectorResult} from '../src/server/presets/connector-results.js';

const receipt=(value:unknown)=>({invocationId:'fixture-invocation',status:'succeeded',result:{content:[{type:'text',text:JSON.stringify(value)}]}});
function fixture(t:test.TestContext, caller:(name:string,args:any)=>Promise<any>){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dw-inbox-wrap-'));
 const app=new DuolaWorkApp({dbPath:path.join(temp,'db'),filesDir:path.join(temp,'files'),autoImportAgentHub:false,externalMcpCaller:caller});
 app.db.upsertMember({id:'m',name:'Fixture',platformId:'mock',driverKind:'mock',location:'local',status:'ready',statusMessage:'',config:{},capabilities:{supportsIsolatedSessions:true,supportsSessionResume:true,supportsCancel:true,maxConcurrentRuns:1}});
 t.after(async()=>{await app.close();fs.rmSync(temp,{recursive:true,force:true});});return app;
}

test('Real DuolaBase receipt and nested MCP errors are unwrapped without turning failures into empty mailboxes',()=>{
 assert.deepEqual(unwrapConnectorResult(receipt({messages:[{id:'one'}]})),{messages:[{id:'one'}]});
 assert.deepEqual(unwrapConnectorResult({content:[{type:'text',text:JSON.stringify(receipt({messages:[]}))}]}),{messages:[]});
 assert.throws(()=>unwrapConnectorResult({invocationId:'fail',status:'succeeded',result:{isError:true,content:[{type:'text',text:'401 authorization expired'}]}}),/401/);
});

test('Saved mail connections produce results from wrapped responses, all accounts advance, and partial pages resume without skipping',async t=>{
 const calls:Array<{id:string;tool:string;args:any}>=[];
 const connectors=[{id:'m163',name:'163 sample',service:'netease-163-mail',status:'active'},...['g1','g2'].map(id=>({id,name:'Gmail '+id,service:'google-gmail',status:'active'}))];
 const app=fixture(t,async(name,args)=>{
  if(name==='connector_list')return {items:connectors};
  if(name==='connector_discover')return args.connectorId==='m163'?['list_messages','read_message','mark_message']:['gmail_list_messages','gmail_get_message'];
  if(name==='connector_call'){
   const id=args.connectorId,tool=args.toolName,a=args.arguments;calls.push({id,tool,args:a});
   if(tool==='list_messages'){
    if(calls.filter(c=>c.tool==='list_messages').length===1)await delay(600);
    return receipt({messages:Array.from({length:3-Number(a.offset)},(_,i)=>({uid:String(i+Number(a.offset)+1),date:new Date().toISOString()})),total:3});
   }
   if(tool==='read_message')return receipt({uid:a.uid,subject:'安全告警：样本',text:'异常登录，请核对',flags:[]});
   if(tool==='gmail_list_messages')return receipt({messages:[{id:'a'},{id:'b'},{id:'c'}]});
   if(tool==='gmail_get_message')return receipt({id:a.messageId,payload:{headers:[{name:'Subject',value:'Service update'},{name:'From',value:'fixture@example.test'}],mimeType:'text/plain',body:{data:Buffer.from('Subscription renews on January 1. Monthly plan $19.').toString('base64url')}}});
  }return {};
 });
 const inst=app.presets.enableInstance({presetId:'inbox-signal'});
 const firstSources:string[]=[];
 for(let i=0;i<3;i++){
  const start=calls.length;await app.presets.scanNow(inst.id,'manual',{maxToolCalls:6,deadlineMs:i===0?1500:10000});firstSources.push(calls[start].id);
 }
 assert.deepEqual(firstSources,['m163','g1','g2'],'Successive passes rotate the first mailbox');
 const dash=await app.presets.getDashboard(inst.id);
 assert.equal(dash.actionCards.length,9,'Each account delivers all three items, even with one detail call per source per pass');
 assert.ok(dash.sources?.every(s=>s.state==='ready'));
 assert.ok(dash.actionCards.filter(c=>c.connectorId.startsWith('g')).every(c=>c.evidenceLevel==='confirmed'),'Full MIME body contributes subscription evidence');
 for(const id of ['g1','g2'])assert.deepEqual(calls.filter(c=>c.id===id&&c.tool==='gmail_get_message').map(c=>c.args.messageId).slice(0,3),['a','b','c']);
 assert.deepEqual(calls.filter(c=>c.tool==='read_message').map(c=>c.args.uid),[1,2,3]);
 assert.ok(!calls.some(c=>/oauth|login|authorize|save|mark_message/.test(c.tool)),'Reading reuses saved connectors and never reauthorizes or writes to mail');
 assert.ok(dash.metrics.find(m=>m.key==='backlog')?.tone!=='bad');
});

test('Capability descriptions count as neither failures nor backlog; actual auth failures stay visible and ordinary results remain available',async t=>{
 let fail=false;
 const app=fixture(t,async(name,args)=>{
  if(name==='connector_list')return {items:[{id:'g',name:'Gmail sample',service:'google-gmail',status:'active'},{id:'f',name:'Feishu sample',service:'feishu',status:'active'}]};
  if(name==='connector_discover')return args.connectorId==='g'?['gmail_list_messages','gmail_get_message']:['feishu_doc_read'];
  if(name==='connector_call')return fail?{invocationId:'bad',status:'succeeded',result:{isError:true,content:[{type:'text',text:'401 unauthorized'}]}}:receipt({resultSizeEstimate:0});
  return {};
 });
 const inst=app.presets.enableInstance({presetId:'inbox-signal'});
 await app.presets.scanNow(inst.id);let dash=await app.presets.getDashboard(inst.id);
 assert.equal(dash.metrics.find(m=>m.key==='backlog')?.value,0);
 assert.equal(dash.metrics.some(m=>m.key==='connection_issues'),false);
 fail=true;await app.presets.scanNow(inst.id);dash=await app.presets.getDashboard(inst.id);
 assert.ok(dash.gaps.some(g=>g.kind==='auth_required'));
 assert.equal(dash.metrics.find(m=>m.key==='connection_issues')?.value,1);
 assert.equal(dash.sources?.find(s=>s.id==='g')?.state,'unavailable');
});

test('163 mark and rollback use the existing connector schema and preserve its original boolean flags',async t=>{
 let seen=true,flagged=false;const writes:any[]=[];
 const app=fixture(t,async(name,args)=>{
  if(name==='connector_list')return {items:[{id:'m163',name:'163 sample',service:'netease-163-mail',status:'active'}]};
  if(name==='connector_discover')return ['list_messages','read_message','mark_message'];
  if(name==='connector_call'){
   const a=args.arguments;
   if(args.toolName==='list_messages')return receipt({messages:a.offset?[]:[{uid:1}],total:1});
   assert.equal(typeof a.uid,'number');assert.equal(a.uid,1);
   if(args.toolName==='read_message')return receipt({uid:1,subject:'安全告警',body:'异常登录，请核对',seen,flagged});
   if(args.toolName==='mark_message'){
    assert.ok(!('flag' in a)&&!('value' in a));writes.push({...a});
    if(typeof a.seen==='boolean')seen=a.seen;if(typeof a.flagged==='boolean')flagged=a.flagged;return receipt({ok:true});
   }
  }return {};
 });
 const inst=app.presets.enableInstance({presetId:'inbox-signal'});await app.presets.scanNow(inst.id);
 const action=(await app.presets.getDashboard(inst.id)).actionCards[0].actions.find(a=>a.actionType==='mark_seen')!;
 await app.presets.executeAction(inst.id,action.id);await app.presets.rollbackAction(inst.id,action.id);
 assert.deepEqual(writes.map(a=>a.seen),[true,true],'Undo restores an originally read email to read');assert.equal(flagged,false);
});
