const fail=()=>{throw Object.assign(Error('MANAGED_WORKSPACE_RESUME_UNCONFIRMED'),{code:'MANAGED_WORKSPACE_RESUME_UNCONFIRMED'});};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===[...keys].sort().join(',');
export function validateEmptyRestoreReport(input,task,report) {
 const {restore_failure_evidence:e,...base}=report??{};
 if(!exact(e,['schema_version','run_id','source_run_id','actor','phase','model_started','output_produced','workspace_clean','workspace_head','evidence_sha256'])
  ||e.schema_version!=='managed-restore-failure-evidence/v1'||e.run_id!==input.run_id||e.actor!==input.authority_claimer
  ||typeof e.source_run_id!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(e.source_run_id)||e.source_run_id===input.run_id
  ||e.phase!=='workspace_restore'||e.model_started!==false||e.output_produced!==false||e.workspace_clean!==true
  ||e.workspace_head!==task.payload?.base_sha||!/^[a-f0-9]{64}$/.test(e.evidence_sha256??'')
  ||!Array.isArray(base.files)||base.files.length!==0||base.workspace_inspection?.clean!==true)fail();
 return {evidence:e,base};
}
