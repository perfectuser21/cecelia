import {readFileSync} from 'node:fs';
const frozen=JSON.parse(readFileSync(new URL('../fixtures/legacy-executor-selection.json',import.meta.url)));
export function legacyTask(full=false){
 const task=structuredClone(frozen),s=task.result.coding_pathway_selection;
 const artifact={path:'/isolated/legacy-proof.json',sha256:'b'.repeat(64)};
 const candidate={task_id:task.id,stage:'candidate',actor:task.claimed_by,head_sha:'a'.repeat(40),pr_url:'https://github.com/perfectuser21/cecelia/pull/41',evidence:[artifact]};
 const proof={task_id:task.id,actor:task.claimed_by,head_sha:candidate.head_sha,pr_url:candidate.pr_url,playbook:s.playbook,source_revision:s.source_revision,evidence:s.acceptance.slice(0,full?5:3).map(criterion=>({criterion,ref:artifact.path,sha256:artifact.sha256}))};
 task.result.ship_candidate=candidate;task.result.coding_pathway_stage_verification={...proof,stage:'candidate',verdict:'recorded',pending_criteria:s.acceptance.slice(full?5:3)};
 if(full)task.result.coding_pathway_verification={...proof,verdict:'pass'};
 return task;
}
