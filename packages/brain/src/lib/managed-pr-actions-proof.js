const CONTEXT='P-Stack original task';
const REPO='perfectuser21/cecelia';
const SHA=/^[a-f0-9]{40}$/;
const fail=()=>{throw Object.assign(Error('MANAGED_PR_SHIPPING_UNCONFIRMED'),{code:'MANAGED_PR_SHIPPING_UNCONFIRMED'});};

export async function verifyActionsStatus(read, input, status) {
 const {repo,head,pr_number:pr,branch,pr_base_sha:base,main_sha:main}=input;
 if(repo!==REPO||!SHA.test(head??'')||!SHA.test(base??'')||!SHA.test(main??'')
  ||!Number.isSafeInteger(pr)||pr<1||typeof branch!=='string'||!branch)fail();
 if(!Number.isSafeInteger(status?.id)||status.state!=='success'||status.context!==CONTEXT)fail();
 const match=new RegExp(`^https://github\\.com/${REPO}/actions/runs/([1-9][0-9]*)$`).exec(status.target_url??'');
 if(!match||!Number.isSafeInteger(Number(match[1])))fail();
 const runId=Number(match[1]);
 let source=null;
 for(let page=1;page<=10;page++) {
  const list=await read(`commits/${head}/statuses?per_page=100&page=${page}`);
  if(!Array.isArray(list)||list.length>100)fail();
  source=list.find(item=>item?.context===CONTEXT);
  if(source||list.length<100)break;
 }
 if(source?.id!==status.id||source.state!=='success'||source.target_url!==status.target_url
  ||source.creator?.id!==41898282||source.creator?.login!=='github-actions[bot]'||source.creator?.type!=='Bot')fail();
 const [pull,run,artifacts]=await Promise.all([read(`pulls/${pr}`),read(`actions/runs/${runId}`),read(`actions/runs/${runId}/artifacts?per_page=100`)]);
 if(pull?.number!==pr||pull.state!=='open'||pull.mergeable!==true||pull.mergeable_state!=='clean'
  ||pull.head?.sha!==head||pull.head?.ref!==branch||pull.head?.repo?.full_name!==repo
  ||pull.base?.sha!==base||pull.base?.ref!=='main'||pull.base?.repo?.full_name!==repo)fail();
 if(run?.id!==runId||run.status!=='completed'||run.conclusion!=='success'||!Number.isSafeInteger(run.run_attempt)||run.run_attempt<1
  ||(run.event!=='workflow_run'&&run.event!=='workflow_dispatch')||run.head_branch!=='main'||!SHA.test(run.head_sha??'')
  ||run.path!=='.github/workflows/pstack-original-task.yml'||run.repository?.full_name!==repo
  ||run.head_repository?.full_name!==repo||!Number.isSafeInteger(run.check_suite_id))fail();
 const [suite,compare]=await Promise.all([read(`check-suites/${run.check_suite_id}`),read(`compare/${run.head_sha}...${main}`)]);
 if(suite?.id!==run.check_suite_id||suite.status!=='completed'||suite.conclusion!=='success'||suite.head_sha!==run.head_sha
  ||suite.app?.id!==15368||suite.app?.slug!=='github-actions'||suite.repository?.full_name!==repo
  ||!['identical','ahead'].includes(compare?.status)||compare.merge_base_commit?.sha!==run.head_sha)fail();
 if(!Array.isArray(artifacts?.artifacts)||artifacts.total_count!==artifacts.artifacts.length||artifacts.total_count>100)fail();
 const name=`pstack-proof-v1-pr-${pr}-head-${head}-base-${base}-status-${status.id}-attempt-${run.run_attempt}`;
 const verification=`pstack-verification-v1-pr-${pr}-head-${head}-base-${base}-attempt-${run.run_attempt}`;
 for(const required of [verification,name]) {
  const found=artifacts.artifacts.filter(item=>item?.name===required);
  if(found.length!==1||!Number.isSafeInteger(found[0].id)||found[0].expired!==false||found[0].workflow_run?.id!==runId)fail();
 }
}
