import { f1WriteSetContains } from '../workflow-foundation/director-f1-domains.js';
import { validateWorkspaceReport, validWorkspaceResumeFile } from './managed-workspace-resume-evidence.js';
const fail=()=>{throw Object.assign(Error('MANAGED_WORKSPACE_RESUME_UNCONFIRMED'),{code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED'});};
const sha=value=>/^[a-f0-9]{40}$/.test(value??'');
const exact=(value,fields)=>value&&typeof value==='object'&&!Array.isArray(value)
  &&Object.keys(value).sort().join(',')===[...fields].sort().join(',');
export function validatePrWorkspaceReport(input,task,report,release) {
 const scope=task.payload?.director_coding_scope, pr=report?.pr;
 if(!exact(pr,['number','head'])||!Number.isSafeInteger(pr.number)||pr.number<1||!sha(pr.head)
   ||scope?.status!=='frozen'||scope?.map_node!=='F1'||scope?.resolver!=='director-cecelia-f1-v1'
   ||report.workspace_inspection?.head!==(report.old_checkout_head??pr.head)||report.workspace_inspection?.clean!==true
   ||(report.old_checkout_head!==undefined&&(!sha(report.old_checkout_head)||!(/^[a-f0-9-]{36}$/i.test(report.pr_update_action_id??''))||report.old_checkout_head===pr.head))
   ||(report.old_checkout_head===undefined&&report.pr_update_action_id!==undefined)
   ||!Array.isArray(report.files)||report.files.length!==0)fail();
 const {pr:_pr,old_checkout_head:_old,pr_update_action_id:_action,...base}=report, {head:_head,...inspection}=base.workspace_inspection;
 validateWorkspaceReport(input,task,{...base,workspace_inspection:inspection},release);
}
export function validatePrSnapshot(snapshot,task,expected) {
 const p=task.payload,scope=p.director_coding_scope;
 if(!exact(snapshot,['repo','branch','base','number','url','head','main','merge_base','files'])
   ||scope?.status!=='frozen'||scope?.map_node!=='F1'||scope?.resolver!=='director-cecelia-f1-v1'
   ||snapshot.repo!==p.base_repo||snapshot.branch!==p.branch||snapshot.base!==p.base_sha
   ||snapshot.number!==expected.number||snapshot.head!==expected.head||!Number.isSafeInteger(snapshot.number)||snapshot.number<1
   ||snapshot.url!==`https://github.com/${p.base_repo}/pull/${snapshot.number}`
   ||![snapshot.head,snapshot.main,snapshot.merge_base].every(sha)
   ||!Array.isArray(snapshot.files)||!snapshot.files.length||snapshot.files.length>1000
   ||!snapshot.files.every(f=>exact(f,['path','status'])&&['added','modified'].includes(f.status)
     &&validWorkspaceResumeFile({path:f.path,mode:'100644',sha256:'a'.repeat(64)}))
   ||new Set(snapshot.files.map(f=>f.path)).size!==snapshot.files.length
   ||snapshot.files.some((f,i)=>i>0&&snapshot.files[i-1].path>=f.path)
   ||!f1WriteSetContains({...scope,path_prefixes:scope.path_prefixes??[]},snapshot.files.map(f=>f.path))) fail();
 return snapshot;
}
