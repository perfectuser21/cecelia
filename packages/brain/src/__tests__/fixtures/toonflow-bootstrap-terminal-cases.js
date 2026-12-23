import {expect} from 'vitest';

export async function verifyBootstrapTerminal({shipping, shippingId, taskId, update, candidate, pull, diff, urls, setMaster, master, pool, withPriorFull}) {
  const revision='2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  const actor=candidate.actor;
  const criteria=['验证候选的改动路径','验证合并后从默认分支安装'];
  const selection={actor,playbook:'bug-fix',source_revision:revision,intent:'更新锁定的技能发行',acceptance:criteria};
  const evidence=criteria.map((criterion,index)=>({criterion,ref:'/evidence/'+index,sha256:String(index+1).repeat(64)}));
  const artifacts=evidence.map(e=>({path:e.ref,sha256:e.sha256,command:'读取实际安装',result:'通过'}));
  const proof={actor,task_id:taskId,head_sha:candidate.head_sha,pr_url:candidate.pr_url,
    source_revision:revision,playbook:selection.playbook};
  const staged={...proof,stage:'candidate',verdict:'recorded',evidence:evidence.slice(0,1),pending_criteria:criteria.slice(1)};
  const first={...candidate,evidence:artifacts.slice(0,1),facts:['原候选检查通过']};
  const complete={...proof,verdict:'pass',evidence};
  const next={...first,evidence:artifacts};
  const patch=(change={})=>({result:{ship_candidate:next,coding_pathway_verification:complete,...change}});
  const query=async()=> (await pool.query('SELECT result FROM tasks WHERE id=$1',[taskId])).rows[0].result;
  expect((await update({result:{coding_pathway_selection:selection}})).status).toBe(200);
  const previousHead = 'b'.repeat(40);
  if (withPriorFull) {
    const comparison = 'https://api.github.com/repos/'+candidate.repo+'/compare/'+master+'...'+previousHead+'?per_page=100';
    urls.set(comparison, {...diff, commits:[{sha:previousHead}]});
    pull.head.sha = previousHead;
    const previous = await update({result:{
      ship_candidate:{...next,head_sha:previousHead},
      coding_pathway_verification:{...complete,head_sha:previousHead},
    }});
    expect(previous.status, JSON.stringify(previous.body)).toBe(200);
    pull.head.sha = candidate.head_sha;
  }
  expect((await update({result:{ship_candidate:first,coding_pathway_stage_verification:staged}})).status).toBe(200);
  const report = {...artifacts[0], verifier:'独立验证者', result:'PASS', head_sha:candidate.head_sha, base_sha:master};
  const initial = {...first, task_id:shippingId, schema_version:1, recorded_at:'2026-12-09T12:00:00Z',
    evidence:[report], dod_evidence:{[criteria[0]]:report.sha256}};
  const final = {...initial, evidence:[report, artifacts[1]],
    dod_evidence:{...initial.dod_evidence, [criteria[1]]:artifacts[1].sha256}};
  const append = (changes={}, extra={}) => shipping({result:{ship_candidate:{...final, ...changes}, ...extra}});
  const readShipping = async () => (await pool.query('SELECT result FROM tasks WHERE id=$1',[shippingId])).rows[0].result;
  expect((await shipping({result:{coding_pathway_selection:selection}})).status).toBe(200);
  expect((await append(initial)).status).toBe(200);
  const before=await query();
  if (withPriorFull) expect(before.coding_pathway_verification.head_sha).toBe(previousHead);
  const merge='d'.repeat(40), tip='e'.repeat(40);
  const compare=(base,head,n)=>'https://api.github.com/repos/'+candidate.repo+'/compare/'+base+'...'+head+'?per_page='+n;
  const mergeDiff={...diff,commits:[{sha:merge}]};
  const history={status:'ahead',base_commit:{sha:merge},merge_base_commit:{sha:merge},
    ahead_by:1,behind_by:0,total_commits:1,commits:[{sha:tip}]};
  urls.set(compare(master,merge,100),mergeDiff);
  urls.set(compare(merge,tip,1),history);
  Object.assign(pull,{state:'closed',merged:true,merged_at:'2026-12-10T01:00:00Z',merge_commit_sha:merge});
  pull.base.repo.default_branch='master';
  setMaster(tip);
  for(const changed of [{facts:['不同事实']},{recorded_at:'改写旧时间'},{evidence:[{...artifacts[0],command:'改写旧证明'},artifacts[1]]}]) {
    expect((await update(patch({ship_candidate:{...next,...changed}}))).status).toBeGreaterThanOrEqual(400);
  }
  expect((await update({result:{ship_candidate:next}})).status).toBe(409);
  for (const changes of [
    {facts:[...initial.facts,'新增事实']}, {recorded_at:'2026-12-10T12:00:00Z'}, {actor:'其他人'},
    {evidence:[artifacts[1]]}, {evidence:[artifacts[1],report]}, {dod_evidence:initial.dod_evidence},
    {dod_evidence:{...final.dod_evidence,[criteria[0]]:artifacts[1].sha256}},
    {evidence:[report,{...report,base_sha:previousHead},artifacts[1]]},
    {evidence:[report,{...artifacts[1],result:'FAIL'}]},
    {evidence:[report,{...artifacts[1],head_sha:candidate.head_sha,verifier:actor,result:'PASS'}]},
  ]) {
    const response = await append(changes);
    expect([409,422],JSON.stringify(changes)).toContain(response.status);
  }
  expect((await append({}, {other:true})).status).toBe(409);
  const replacedCriterion={...evidence[1],criterion:criteria[0]};
  expect((await update(patch({coding_pathway_verification:{...complete,evidence:[replacedCriterion,evidence[1]]}}))).status).toBe(409);
  for(const field of ['head','base']) {
    const original=pull[field].ref;
    pull[field].ref='other';
    expect((await update(patch())).status).toBe(409);
    pull[field].ref=original;
  }
  const originalClosed=pull.merged;
  pull.merged=false;
  expect((await update(patch())).status).toBe(409);
  pull.merged=originalClosed;
  history.merge_base_commit={sha:tip};
  expect((await update(patch())).status).toBeGreaterThanOrEqual(400);
  expect((await append()).status).toBe(409);
  history.merge_base_commit={sha:merge};
  const allowed=mergeDiff.files;
  mergeDiff.files=[{filename:'src/unrelated.js',status:'added'}];
  expect((await update(patch())).status).toBeGreaterThanOrEqual(400);
  const invalidPath = await append();
  mergeDiff.files=allowed;
  pull.base.repo.default_branch='different';
  expect((await update(patch())).status).toBeGreaterThanOrEqual(400);
  pull.base.repo.default_branch='master';
  expect(await query()).toEqual(before);
  expect((await readShipping()).ship_candidate).toEqual(initial);
  for(const currentMaster of [merge,tip]){
    setMaster(currentMaster);
    const receipt = await append();
    expect(receipt.status,JSON.stringify(receipt.body)).toBe(200);
    expect((await readShipping()).ship_candidate).toEqual(final);
    const accepted=await update(patch());
    expect(accepted.status,JSON.stringify(accepted.body)).toBe(200);
  }
  expect(invalidPath.body.code).toBe('canvas_diff_unverified');
  expect(await query()).toMatchObject({ship_candidate:next,coding_pathway_stage_verification:staged,coding_pathway_verification:complete});
  const alteredArtifacts = [...artifacts, {...artifacts[1], path:'/evidence/late'}];
  const alteredProof = {...complete, evidence:[evidence[0], {...evidence[1], ref:'/evidence/late'}]};
  expect((await update(patch({ship_candidate:{...next,evidence:alteredArtifacts},coding_pathway_verification:alteredProof}))).status).toBe(409);
  setMaster(master);
  Object.assign(pull,{state:'open',merged:false});
}
