'use strict';
const assert = require('node:assert/strict');
const { randomUUID, generateKeyPairSync, createHash, verify } = require('node:crypto');
// 以仓库快照为工作目录，在不加载测试框架的 Node 进程中使用本地生成的测试密钥。
const root = process.cwd() + '/packages/brain/scripts/fleet-worker/';
const hash = s => createHash('sha256').update(s).digest('hex');
const missing = ['配置 config.json 的 state 应为 ready','配置 config.json 的 mode 应为 active'];
const pending = ['合并后验证发布站点'];
const criteria = [...missing,...pending];
const good = missing.map((criterion,i)=>({criterion,assertion:{kind:'json_scalar',path:'config.json',
  pointer:[i?'mode':'state'],equals:i?'active':'ready'}}));
const partial = [{criterion:missing[0],assertion:{...good[0].assertion,equals:'draft'}}];
const invalid = [...partial,{criterion:missing[1],assertion:{...good[1].assertion,pointer:'mode'}}];

function context(contract) {
  const id=randomUUID(), repo='perfectuser21/zenithjoy-skills', pr=41;
  const base='b'.repeat(40),head='a'.repeat(40),actor='headed:developer',development=randomUUID();
  const pr_url='https://github.com/'+repo+'/pull/'+pr;
  const selection={source_revision:head,playbook:'bug-fix',intent:'修复配置',actor,acceptance:[...criteria]};
  const evidence=missing.map(criterion=>({criterion,ref:'/fixture/output.json',sha256:'b'.repeat(64)}));
  const task={id,task_type:'codex_dev',status:'in_progress',executor_kind:'external-worker',claimed_by:actor,
    payload:{registered_coding:true,work_kind:'coding_mutation',base_repo:repo,repo:'zenithjoy-skills',
      base_sha:base,base_ref:'refs/heads/main',mode:'headless',current_run_id:development},
    result:{coding_pathway_selection:selection,
      ship_candidate:{schema_version:1,task_id:id,stage:'candidate',actor,repo,pr_number:pr,pr_url,head_sha:head,
        pr_state:'OPEN',merged:false,evidence:[{path:evidence[0].ref,sha256:evidence[0].sha256}]},
      coding_pathway_stage_verification:{source_revision:head,playbook:'bug-fix',task_id:id,actor,pr_url,
        head_sha:head,stage:'candidate',verdict:'recorded',evidence,pending_criteria:[...pending]},
      coding_pathway_qa_failure:{code:'CODING_MERGE_INDEPENDENT_CASE_MISSING',exit_code:78,repo,pr,base,head,
        development_run_id:development,run_id:randomUUID(),criteria_sha256:contract.criteriaDigest(criteria)}}};
  const binding=contract.authorBinding(task);
  const child={id:binding.author_task_id,parent_task_id:id,status:'in_progress',executor_kind:'external-worker',
    task_type:'codex_test_gen',claimed_by:contract.OWNER,payload:{registered_qa_author:binding}};
  const wire={...binding};
  delete wire.criteria;
  return {pin:{...wire,phase:'case-author',run_id:contract.authorRunId(task,binding,0)},
    ledger:{readTask:key=>structuredClone(key===id?task:child),
      readPullRequest:()=>({repo,pr,base,head,changed_files:1,state:'OPEN',merged:false,base_ref:'refs/heads/main'}),
      readGitHub:()=>[{filename:'config.json',patch:'-{"state":"draft","mode":"inactive"}\n+{"state":"ready","mode":"active"}'}]}};
}

async function main(){
  const contract=require(root+'qa-author-contract.cjs');
  const {authorMissingCases,authorFailureExitCode}=await import(root+'poteto-qa-author.mjs');
  const {proposedCase}=await import(root+'poteto-qa-registrar.mjs');
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  for(const [name,drafts,order,code,reuse] of [
    ['合格首稿',[good],'ARS',0],
    ['缺项后全量重写',[partial,good],'AARS',0],
    ['无效断言后全量重写',[invalid,good],'AARS',0],
    ['连续缺项',[partial,partial],'AAA',85],
    ['分项补全',[partial,partial,[good[0]],[good[1]]],'AAAARS',0],
    ['分项末项缺证',[[],[],[good[0]],[]],'AAAA',85],
    ['分项判据错位',[partial,partial,[good[1]]],'AAA',92],
    ['分项复核拒绝',[[],[],[good[0]],[good[1]]],'AAAAR',88],
    ['分项复核复用线程',[[],[],[good[0]],[good[1]]],'AAAAR',87,'R'],
    ['连续无效',[invalid,invalid],'AA',92],
    ['重写后复核拒绝',[partial,good],'AAR',88],
    ['重写沿用初稿线程',[partial,good],'AA',87,'A'],
    ['复核沿用重写线程',[invalid,good],'AAR',87,'R']
  ]) {
    const {pin,ledger}=context(contract);
    const calls=[],saved=new Map();
    let response,failure;
    const runJudge=(prompt,instructions,role)=>{
      const input=JSON.parse(prompt),kind=role==='case-review'?'R':role===undefined?'A':'?';
      const authors=calls.filter(c=>c.kind==='A');
      const id=kind===reuse && authors.length ? authors.at(-1).id : randomUUID();
      calls.push({kind,input,id});
      const answer=kind==='A'?{proposals:drafts[authors.length]??[]}:
        {approved:code!==88,proposals_sha256:input.proposals_sha256,feedback:null};
      const stdout=[{type:'thread.started',thread_id:id},{type:'turn.started'},
        {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(answer)}},
        {type:'turn.completed'}].map(x=>JSON.stringify(x)).join('\n');
      return {stdin_sha256:hash(prompt),stdout};
    };
    const register=envelope=>{
      calls.push({kind:'S',envelope});
      const body=JSON.parse(Buffer.from(envelope.body,'base64url').toString());
      const registrations=body.proposals.map(p=>{
        const {registration}=proposedCase(body,p);
        saved.set(p.criterion,registration);
        const {criterion,case_id,case_pin}=registration;
        return {criterion,case_id,case_pin};
      });
      return {status:'registered',head:pin.head,author_task_id:pin.author_task_id,criteria_sha256:pin.criteria_sha256,registrations};
    };
    try {
      response=await authorMissingCases(pin,{ledger,runJudge,reviewKey:privateKey,afterMerge:[...pending],
        lookupRepo:repo=>({repo,image:'sha256:'+'c'.repeat(64)}),readCase:key=>saved.get(key.criterion)??null,
        register,recordFeedback:()=>{}});
    } catch(error) {
      if(authorFailureExitCode(error)===80) throw error;
      failure=error;
    }
    const actual=calls.map(x=>x.kind).join('');
    if(!calls.length) throw Error('测试上下文不可用 '+failure?.message);
    try {
      assert.equal(actual,order,name+'，实测 '+actual+'，'+(failure?.message??'成功'));
      assert.equal(failure?authorFailureExitCode(failure):0,code);
      for(const [index,{kind,input}] of calls.entries()){
        if(kind==='S') continue;
        assert.deepEqual(input.criteria,criteria);
        assert.deepEqual(input.missing,kind==='A' && index>=2 ? [missing[index-2]] : missing);
        assert.deepEqual(input.changes,calls[0].input.changes);
        if(kind==='R'){
          assert.deepEqual(input.proposals,good);
          assert.equal(input.proposals_sha256,hash(JSON.stringify(good)));
        }
      }
      if(code) assert.equal(saved.size,0);
      else {
        assert.equal(response.status,'registered');
        assert.deepEqual([...saved.keys()],missing);
        const {body,signature}=calls.at(-1).envelope;
        const bytes=Buffer.from(body,'base64url');
        assert(verify(null,bytes,publicKey,Buffer.from(signature,'base64url')));
        const payload=JSON.parse(bytes.toString());
        assert.deepEqual(payload.proposals,good);
        assert.equal(payload.author_thread_id,calls.at(-3).id);
        assert.equal(payload.review_thread_id,calls.at(-2).id);
        assert.equal(payload.criteria_sha256,pin.criteria_sha256);
      }
      process.stdout.write(name+'\n');
    } catch(error){
      if(error.code!=='ERR_ASSERTION') throw error;
      process.stderr.write(name+' '+error.message+'\n');
      process.exitCode=1;
    }
  }
}
main().catch(error=>{process.stderr.write(String(error)+'\n');process.exitCode=125;});
