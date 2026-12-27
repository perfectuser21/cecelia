import { isDeepStrictEqual } from 'node:util';
import { f1WriteSetContains } from '../workflow-foundation/director-f1-domains.js';
const reasons=['非受管工作树','存在开发锁或心跳','缺少原单','原单标记格式未知','开发标记存在保留项或字段异常'];
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const count=value=>Number.isSafeInteger(value)&&value>=0;
const exact=(value,fields)=>value&&typeof value==='object'&&!Array.isArray(value)
  && Object.keys(value).sort().join(',')===[...fields].sort().join(',');
/** Only operator-attested counters and digests cross into the isolated worker. */
export function validOperatorInventory(value) {
 if(!exact(value,['schema_version','operator_verified','total','main','attached','kept','removed','reasons','list_sha256','report_sha256'])
  ||value.schema_version!=='worktree_inventory/v1'||value.operator_verified!==true
  ||![value.total,value.main,value.attached,value.kept,value.removed].every(count)
  ||!exact(value.reasons,reasons)||!reasons.every(key=>count(value.reasons[key]))
  ||!digest(value.list_sha256)||!digest(value.report_sha256))return false;
 const sum=reasons.reduce((n,key)=>n+value.reasons[key],0);
 return Number.isSafeInteger(sum)&&value.main+value.attached===value.total
  &&value.kept+value.removed===value.attached&&sum===value.kept;
}

const HASH=/^[a-f0-9]{64}$/;
const hex=value=>HASH.test(value??'');
const fail=()=>{throw Object.assign(Error('MANAGED_WORKSPACE_RESUME_UNCONFIRMED'),{code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED'});};
export function validWorkspaceResumeFile(file) {
  return file && Object.keys(file).sort().join(',') === 'mode,path,sha256' && typeof file.path === 'string'
    && Buffer.byteLength(file.path) <= 1024 && !/[\\:\p{Cc}]/u.test(file.path)
    && file.path.split('/').every(s => s && s !== '.' && s !== '..' && s !== '.git' && !s.startsWith('-'))
    && HASH.test(file.sha256 ?? '') && ['100644','100755'].includes(file.mode);
}

export function validateWorkspaceReport(input,task,report,release) {
 const p=task.payload, files=report?.files, scope=p.director_coding_scope;
 if(!exact(report,['schema_version','task_id','old_run_id','claimer','claim_epoch','approved_by','verdict','workspace_inspection','repo','branch','base_sha','scope','files','release',...(report?.operator_verified_inventory===undefined?[]:['operator_verified_inventory'])])
   ||(report.operator_verified_inventory!==undefined&&!validOperatorInventory(report.operator_verified_inventory))
   ||!exact(report.workspace_inspection,['actor','verified','tracked_regular_changes_only','complete','clean','profile_verified','evidence_sha256'])
   ||!exact(report.release,['commit','runner_sha256','coding_skill_sha256','managed_usage_sha256'])
   ||report?.schema_version!=='managed-workspace-resume-review/v1'||report.task_id!==task.id||report.old_run_id!==input.run_id
   ||report.claimer!==input.claimer||report.claim_epoch!==input.claim_epoch||report.approved_by!==input.authority_claimer
   ||report.verdict!=='PASS'||report.workspace_inspection?.actor!==input.authority_claimer
   ||report.workspace_inspection?.verified!==true||report.workspace_inspection?.tracked_regular_changes_only!==true
   ||report.workspace_inspection?.complete!==true||report.workspace_inspection?.profile_verified!==true
   ||report.workspace_inspection?.clean!==(Array.isArray(files)&&files.length===0)
   ||!hex(report.workspace_inspection?.evidence_sha256)||report.repo!==p.base_repo||report.branch!==p.branch||report.base_sha!==p.base_sha
   ||!isDeepStrictEqual(report.scope,scope)||!isDeepStrictEqual(report.release,release)
   ||!Array.isArray(files)||files.length>1000||!files.every(validWorkspaceResumeFile)
   ||new Set(files.map(x=>x.path)).size!==files.length
   ||(files.length>0&&!f1WriteSetContains({...scope,path_prefixes:scope?.path_prefixes??[]},files.map(x=>x.path)))) fail();
}
