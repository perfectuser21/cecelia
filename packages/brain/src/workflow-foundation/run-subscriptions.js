import {UUID} from './contracts.js';
import {digest} from '../orchestrator/commander-decision.js';
import {createFoundationTask} from './registry.js';

// 配置只读 Brain 环境。一个租户在同一执行机上只认一个固定的优化入口。
export function reviewSubscriptions() {
  const raw=process.env.CECELIA_RUN_REVIEW_SUBSCRIPTIONS;
  if(!raw)return [];
  let routes;
  try {routes=JSON.parse(raw);} catch {return [];}
  if(!Array.isArray(routes))return [];
  const seen=new Set();
  for(const route of routes){
    if(!route || typeof route!=='object' || Object.keys(route).length!==4)return [];
    const {tenant_id,machine_id,workflow_id,release_id}=route;
    if(typeof tenant_id!=='string'||!tenant_id.trim()||tenant_id!==tenant_id.trim()||tenant_id.includes('\0')
       ||typeof machine_id!=='string'||!/^[a-zA-Z0-9_.-]{1,100}$/.test(machine_id)
       ||![workflow_id,release_id].every(x=>typeof x==='string'&&UUID.test(x)&&x.toLowerCase()===x))return [];
    const key=JSON.stringify([tenant_id,machine_id]);
    if(seen.has(key))return [];
    seen.add(key);
  }
  return routes;
}

// 每个流程仅取最新完整百次的末尾锚点。启用订阅不会回放更早的批次。
const NEXT_WINDOW=`
  WITH ranked AS (
    SELECT b.workflow_id, r.run_id, r.ended_at,
           row_number() OVER (PARTITION BY b.workflow_id ORDER BY r.ended_at,r.run_id) AS ordinal,
           count(*) OVER (PARTITION BY b.workflow_id) AS total
      FROM task_runs r
      JOIN tasks t ON t.id=r.task_id
      JOIN run_definition_bindings b ON b.task_run_id=r.id AND b.run_id=r.run_id
      JOIN release_versions v ON v.id=b.release_id
     WHERE t.tenant_id=$1 AND v.environment='production' AND split_part(v.target,'/',1)=$2
       AND b.source_kind='internal' AND b.actor='commander-foundation'
       AND r.context->>'source'='commander-foundation'
       AND r.ended_at IS NOT NULL AND r.status IN ('success','failed','timeout','cancelled')
       AND NOT (b.workflow_id=ANY($3::uuid[]))
       AND t.payload->>'source' IS DISTINCT FROM 'foundation_run_review'
  )
  SELECT workflow_id,run_id AS through_run_id FROM ranked
   WHERE ordinal=total-total%100
     AND NOT EXISTS (
       SELECT 1 FROM tasks t
        WHERE t.tenant_id=$1 AND t.payload->>'source'='foundation_run_review'
          AND t.payload#>>'{workflow_input,through_run_id}'=ranked.run_id
     )
   ORDER BY ended_at,run_id LIMIT 1`;

export async function enqueueRunReviews(pool,machineId){
  const routes=reviewSubscriptions();
  const excluded=routes.map(route=>route.workflow_id);
  let unavailable;
  for(const route of routes){
    if(route.machine_id!==machineId)continue;
    const {tenant_id,workflow_id,release_id}=route;
    const {rows:[input]}=await pool.query(NEXT_WINDOW,[tenant_id,machineId,excluded]);
    if(!input)continue;
    const idempotency_key=digest({tenant_id,machineId,input});
    try {
      return await createFoundationTask(pool,{workflow_id,release_id,input,idempotency_key,
        title:'工作流百次运行复盘 · '+input.workflow_id},{reviewSubscription:route});
    } catch (error) {
      // 单个租户的发布失效，不应让同机其他订阅一直排不上。未知写入结果仍保留给下轮核实。
      if(![400,403,404,409,422].includes(error.status))throw error;
      unavailable=error;
    }
  }
  if(unavailable)throw unavailable;
  return null;
}
