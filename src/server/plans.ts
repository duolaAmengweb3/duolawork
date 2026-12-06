import type {PlanProposal} from '../shared/types.js';
import type {DynamicToolDefinition} from './drivers/types.js';
import {redactSecrets} from './drivers/types.js';

export const SUBMIT_PLAN_TOOL:DynamicToolDefinition={name:'submit_plan',description:'提交只读调研形成的实施方案与最多三个范围问题，等待用户批准。此操作不修改项目文件。',
 inputSchema:{type:'object',properties:{summary:{type:'string'},steps:{type:'array',minItems:1,maxItems:40,items:{type:'object',properties:{title:{type:'string'},details:{type:'string'}},required:['title'],additionalProperties:false}},
  questions:{type:'array',maxItems:3,items:{type:'object',properties:{id:{type:'string'},question:{type:'string'},options:{type:'array',items:{type:'string'}}},required:['id','question'],additionalProperties:false}}},required:['summary','steps'],additionalProperties:false}};
export const PLAN_INSTRUCTIONS='当前为方案模式。只读调研，不修改文件，不执行写入命令，不派发任务。完成后调用 submit_plan，给出 summary、steps[{title,details}] 和最多三个 questions[{id,question,options}]。questions 只问范围与取舍，不索取密码、密钥或验证码。没有此工具时，在回复末尾输出 <duolawork_plan>同样结构的 JSON</duolawork_plan>。之后等待用户批准，不得自行执行。';
export function normalizePlan(value:unknown):PlanProposal{
 if(!value||typeof value!=='object')throw new Error('请提供完整方案');
 const input=value as Record<string,any>;
 const text=(value:unknown,max:number)=>redactSecrets(typeof value==='string'?value.trim():'',max);
 const summary=text(input.summary,4000);
 const steps=Array.isArray(input.steps)?input.steps.slice(0,40).map(step=>typeof step==='string'?{title:text(step,400)}:{title:text(step?.title,400),details:text(step?.details,6000)}).filter(step=>step.title):[];
 const ids=new Set<string>();
 const questions=Array.isArray(input.questions)?input.questions.slice(0,3).map((question,index)=>{
  const id=text(question.id,80)||'q'+index;if(ids.has(id))throw new Error('方案问题的编号不能重复');ids.add(id);
  return{id,question:text(question.question,1000),options:Array.isArray(question.options)?question.options.slice(0,8).map((option:unknown)=>text(option,500)).filter(Boolean):[]};
 }).filter(question=>question.question):[];
 if(!summary||!steps.length||Buffer.byteLength(JSON.stringify({summary,steps,questions}))>64000)throw new Error('请提供摘要与具体实施步骤，方案总长不超过 64 KiB');
 return{summary,steps,questions};
}
export function parsePlanReply(text:string){
 const match=/<duolawork_plan>\s*([\s\S]*?)\s*<\/duolawork_plan>/i.exec(text);
 if(!match)return null;
 return normalizePlan(JSON.parse(match[1]));
}
export function planMarkdown(plan:PlanProposal){return[plan.summary,...plan.steps.map((step,index)=>`${index+1}. ${step.title}${step.details?'\n   '+step.details:''}`),
 ...plan.questions.map(question=>'待确认：'+question.question)].join('\n\n');}
