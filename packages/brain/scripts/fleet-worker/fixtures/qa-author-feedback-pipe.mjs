// 使用真实反馈管道，只替换 GitHub、任务账本和模型的网络调用。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { authorMissingCases } from '../poteto-qa-author.mjs';

const { task, child, pull, pin, closePipe } = JSON.parse(fs.readFileSync(0,'utf8'));
const ledger = {
  readTask:async id=>id===task.id?task:child,
  readPullRequest:async()=>pull,
  readGitHub:async()=>[{filename:'config.json',patch:'enabled: true, state: ready'}],
};
const criteria = task.result.coding_pathway_selection.acceptance;
const drafts = criteria.map((criterion,i)=>({criterion,assertion:{
  kind:'json_scalar',path:'config.json',pointer:[i?'state':'enabled'],equals:i?'draft':true,
}}));
const revised = {...drafts[1],assertion:{...drafts[1].assertion,equals:'ready'}};
const authors=[], reviews=[];
let registered=false;
async function runJudge(prompt,instructions,format) {
  const input=JSON.parse(prompt);
  let answer;
  if(format==='case-review'){
    reviews.push(input);
    answer={approved:false,proposals_sha256:input.proposals_sha256,
      feedback:reviews.length===1?{...input.targets[1],kind:'repairable',reason:'weak_assertion'}:null};
  } else if(format==='case-material'){
    const {criterion_sha256,previous_proposal_sha256,proposal_sha256,reason}=input;
    answer={criterion_sha256,previous_proposal_sha256,proposal_sha256,reason,material_change:true};
  } else {
    authors.push(input.missing);
    answer={proposals:authors.length===1?drafts:[revised]};
  }
  const events=[{type:'thread.started',thread_id:randomUUID()},{type:'turn.started'},
    {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(answer)}},{type:'turn.completed'}];
  return {stdin_sha256:createHash('sha256').update(prompt).digest('hex'),
    stdout:events.map(event=>JSON.stringify(event)).join('\n')};
}
if(closePipe) fs.closeSync(3);
let failure;
try {
  await authorMissingCases(pin,{ledger,runJudge,reviewKey:{asymmetricKeyType:'ed25519'},
    readCase:()=>null,lookupRepo:repo=>({repo,image:'sha256:'+'c'.repeat(64)}),
    register:async()=>{registered=true;throw Error('unexpected_registration');}});
} catch(error) { failure=error.message; }
process.stdout.write(JSON.stringify({authors,reviews,registered,failure}));
