import {useState} from 'react';
import type {ThreadMessageRecord,ThreadRecord} from '../shared/types.js';
import {useI18n} from './lib/i18n.js';
import {MarkdownView} from './markdown.js';
import {workMateRequest} from './WorkMatePanel.js';
export default function PlanCard({message,thread,running,onApproved}:{message:ThreadMessageRecord;thread:ThreadRecord;running:boolean;onApproved:()=>void}){
 const{L}=useI18n();const plan=message.plan!;
 const[answers,setAnswers]=useState<Record<string,string>>(plan.answers??{});const[busy,setBusy]=useState(false);const[error,setError]=useState('');
 const missing=plan.questions.some(question=>!answers[question.id]?.trim());
 return<section className="plan-card" data-testid="plan-proposal" aria-label={L('实施方案','Implementation plan')}>
  <div className="plan-heading"><strong>{plan.approvedAt?L('方案已批准','Plan approved'):L('待批准方案','Plan for approval')}</strong><span>Plan</span></div>
  <MarkdownView text={plan.summary}/>
  <ol>{plan.steps.map((step,index)=><li key={index}><strong>{step.title}</strong>{step.details&&<MarkdownView text={step.details}/>}</li>)}</ol>
  {plan.questions.map(question=><fieldset key={question.id} disabled={busy||Boolean(plan.approvedAt)}><legend>{question.question}</legend>
   <div className="plan-options">{question.options.map(option=><button type="button" className="dw-btn dw-btn-outline dw-btn-sm" key={option}
    aria-pressed={answers[question.id]===option} onClick={()=>setAnswers(current=>({...current,[question.id]:option}))}>{option}</button>)}</div>
   <input className="dw-input" aria-label={question.question} maxLength={2000} value={answers[question.id]??''}
    placeholder={L('选择上方选项，或填写答案','Choose an option or enter an answer')} onChange={event=>setAnswers(current=>({...current,[question.id]:event.target.value}))}/>
  </fieldset>)}
  {error&&<p role="alert" className="workbench-tool-error">{error}</p>}
  {!plan.approvedAt&&<div className="plan-approval"><p>{L('可先切换执行成员、模型和权限，再批准方案。','Choose the execution agent, model and permissions before approving.')}</p>
   <button type="button" className="dw-btn dw-btn-primary" disabled={busy||running||missing||thread.interactionMode!=='plan'||thread.permissionMode==='read_only'} onClick={async()=>{
    setBusy(true);setError('');try{await workMateRequest('/api/v2/threads/'+encodeURIComponent(thread.id)+'/approve-plan','POST',{messageId:message.id,answers});onApproved();}
    catch(error){setError((error as Error).message);}finally{setBusy(false);}
   }}>{busy?L('正在开始…','Starting…'):L('批准方案并开始执行','Approve plan and execute')}</button>
   {thread.permissionMode==='read_only'&&<small>{L('请先选择允许执行的权限档位。','Select execution permissions first.')}</small>}
  </div>}
 </section>;
}
