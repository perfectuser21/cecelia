import { isDeepStrictEqual } from 'node:util';
import { directory, MANAGED_CODING_PROFILE } from '../execution-directory/directory.js';
import { resolvePrimaryWorkerId } from '../machine-registry.js';
import { hasScopedManagedCodingAuthority } from './managed-project-dispatch.js';
import { readDispatchRoutingReceipt, assertDispatchRoutingReceipt } from './dispatch-receipt-authority.js';
import { projectDispatchFields, projectAllowsDispatch } from './project-dispatch.js';

const SERIAL_SCOPE={status:'serial',resolver:'director-exact-scope-v1',gap:'request_binding_missing',map_node:'F1'};
const SERIAL_REPO='perfectuser21/cecelia';

/** Existing serial dispatch authority grants execution, never file write scope. */
export async function hasWorkspaceResumeAuthority(db,task,files,{scopedAuthority=hasScopedManagedCodingAuthority}={}) {
 const p=task.payload??{};
 if(!isDeepStrictEqual(p.director_coding_scope,SERIAL_SCOPE)) return scopedAuthority(db,task);
 if(!Array.isArray(files)||files.length!==0||task.task_type!=='codex_dev'||task.status!=='in_progress'
   ||!task.project_id||p.repo!=='cecelia'||p.base_repo!==SERIAL_REPO||p.base_ref!=null
   ||p.orchestrator!=='codex-bridge'||p.executor!=='codex'||p.work_kind!=='coding_mutation')return false;
 const route=await readDispatchRoutingReceipt(db,task,{latest:true});
 try {assertDispatchRoutingReceipt(task,route,{hasV2Run:route?.has_v2_run===true});} catch {return false;}
 if(route?.evidence?.branch!==p.branch||route?.evidence?.base_sha!==p.base_sha
   ||!isDeepStrictEqual(route?.evidence?.director_coding_scope,p.director_coding_scope))return false;
 const snapshot=await directory.refresh({pool:db}), machineId=resolvePrimaryWorkerId();
 return directory.withSnapshot(snapshot,()=>directory.targets(MANAGED_CODING_PROFILE).some(target=>
  target.machine===machineId&&target.provider==='codex'&&Boolean(directory.matches({machineId,surface:'harness',
   provider:'codex',account:target.account,profileId:MANAGED_CODING_PROFILE,repo:SERIAL_REPO}))));
}

/** Reuse the ordinary scheduler's project lock and serial/scoped peer checks. */
export async function workspaceResumeProjectGate(db,task,lock=true) {
 if(!task.project_id)return false;
 const {rows:[fields]}=await db.query(`SELECT ${projectDispatchFields} FROM tasks t WHERE t.id=$1 AND t.project_id=$2`,[task.id,task.project_id]);
 return Boolean(fields&&await projectAllowsDispatch(db,task,fields,lock));
}
