import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { TASK_MUTATION_RATE_LIMIT_OPTIONS } from './task-mutation-rate-limit.js';
import { internalAuthOrLoopback } from '../middleware/internal-auth.js';
import { codingPathwayCandidateVerification } from '../lib/coding-pathway-completion.js';
import { readIndependentE2E } from '../lib/poteto-independent-e2e.js';
import { dispatchCodingQa } from '../execution-directory/coding-worker.js';
import { CODING_MUTATION_TASK_TYPES } from '../lib/task-type-registry.js';
import workspacePolicy from '../../scripts/fleet-worker/workspace-manager.cjs';
import {readCandidateF1Impact} from '../f1-authority-source/candidate-impact.js';
import { F1_TASK_REQUIRED_SQL, F1_TASK_ROUTE_VALID_SQL, readF1AuthorityForTask, readF1Registry, registerF1AuthoritySource } from '../f1-authority-source/source.js';

// 与当前统一开发 Skill 的已核验上游锁定版本一起更新。
const POTETO_UPSTREAM_REVISION = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';

function mergeIdentity(query) {
  const { repo, pr, head } = query;
  if (typeof repo !== 'string' || !Object.hasOwn(workspacePolicy.FLEET_REPOSITORIES, repo)
    || typeof pr !== 'string' || !/^[1-9][0-9]{0,8}$/.test(pr)
    || typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head)) return null;
  return { repo, pr: Number(pr), head, url: `https://github.com/${repo}/pull/${pr}` };
}

function verifyCandidate(task, identity) {
  if (task?.status !== 'in_progress'
    || (!CODING_MUTATION_TASK_TYPES.includes(task.task_type) && task.payload?.work_kind !== 'coding_mutation')) return null;
  const { ship_candidate: candidate } = task.result ?? {};
  if (candidate?.schema_version !== 1 || candidate.pr_state !== 'OPEN' || candidate.merged !== false
    || candidate.repo !== identity.repo || candidate.pr_number !== identity.pr
    || candidate.pr_url !== identity.url || candidate.head_sha !== identity.head) return null;
  const proof = codingPathwayCandidateVerification(task);
  if (proof?.source_revision !== POTETO_UPSTREAM_REVISION) return null;
  return { verdict: 'pass', task_id: task.id, repo: identity.repo, pr: identity.pr, head: identity.head,
    playbook: proof.playbook, source_revision: proof.source_revision,
    ...(proof.verdict === 'recorded' ? { stage: proof.stage, pending_criteria: proof.pending_criteria } : {}),
  };
}

async function withTaskTransaction(pool,taskId,action){
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    await db.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
    const result=await action(db);
    await db.query('COMMIT');
    return result;
  }catch(error){await db.query('ROLLBACK');throw error;}
  finally{db.release();}
}
const CANDIDATE_SQL=`SELECT id,status,claimed_by,task_type,payload,result,
  ${F1_TASK_REQUIRED_SQL} AS canonical_f1_required,
  ${F1_TASK_ROUTE_VALID_SQL} AS canonical_f1_route_valid
  FROM tasks WHERE status='in_progress' AND (
    result #>> '{ship_candidate,pr_url}'=$1
    OR (result #>> '{ship_candidate,repo}'=$2 AND result #>> '{ship_candidate,head_sha}'=$3))
  LIMIT 2`;
const reply=(status,body)=>({status,body});
const missing=rows=>reply(409,{verdict:'blocked',code:rows.length?'CODING_MERGE_TASK_AMBIGUOUS':'CODING_MERGE_CANDIDATE_MISSING'});

export function createCodingMergeGateRouter({ pool, independentPublicKey = process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY,
  dispatchQa = dispatchCodingQa, f1SourceOptions = {}, transaction = withTaskTransaction, readCandidateImpact=readCandidateF1Impact }) {
  const router = Router();
  const candidate = (independent, action) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const identity = mergeIdentity(req.query);
    const { base } = req.query;
    if (!identity || (independent && (typeof base !== 'string' || !/^[a-f0-9]{40}$/.test(base)))) {
      return res.status(400).json({ verdict: 'blocked', code: 'CODING_MERGE_IDENTITY_INVALID' });
    }
    try {
      const impact=await readCandidateImpact(pool,{...identity,base});
      if(typeof impact?.required!=='boolean')return res.status(409).json({verdict:'blocked',code:'F1_CANDIDATE_IMPACT_UNAVAILABLE'});
      const args=[identity.url,identity.repo,identity.head];
      const initial=await pool.query(CANDIDATE_SQL,args);
      if(initial.rows.length!==1){const result=missing(initial.rows);return res.status(result.status).json(result.body);}
      const result=await transaction(pool,initial.rows[0].id,async db=>{
      const {rows}=await db.query(CANDIDATE_SQL,args);
      if(rows.length!==1)return missing(rows);
      if(rows[0].id!==initial.rows[0].id)return reply(409,{verdict:'blocked',code:'CODING_MERGE_CANDIDATE_CHANGED'});
      const receipt=verifyCandidate(rows[0],identity);
      if(!receipt)return reply(409,{verdict:'blocked',code:'CODING_MERGE_CANDIDATE_UNVERIFIED'});
      if(rows[0].canonical_f1_route_valid===false)return reply(409,{verdict:'blocked',code:'F1_AUTHORITY_UNAVAILABLE'});
      const taskAuthority={...rows[0],canonical_f1_required:rows[0].canonical_f1_required===true||impact.required,canonical_f1_route_valid:rows[0].canonical_f1_route_valid!==false};
      if(taskAuthority.canonical_f1_required)await db.query("SELECT pg_advisory_xact_lock(hashtext($1))",['existing-factory-consumer-evidence']);
      if(taskAuthority.canonical_f1_required)await readF1Registry(db,{lock:true});
      const authority=await readF1AuthorityForTask(db,taskAuthority);
      if(authority&&(typeof base!=='string'||!/^[a-f0-9]{40}$/.test(base)||impact.provenance?.base_revision&&impact.provenance.base_revision!==base))return reply(400,{verdict:'blocked',code:'CODING_MERGE_IDENTITY_INVALID'});
      if(action==='authority')return reply(200,{...receipt,base,authority});
      if (action) return {dispatch:{task:rows[0],candidate:{...identity,base,...(authority?{authority_digest:authority.digest}:{})},action}};
      if (independent || authority) {
        const task = rows[0];
        const writing = req.method === 'POST';
        const independent_e2e = req.body?.independent_e2e;
        const source = writing ? { ...task, result: { ...task.result, independent_e2e } } : task;
        const proof = readIndependentE2E(source, { ...identity, base }, independentPublicKey, receipt.pending_criteria, authority);
        if (!proof) return reply(409,{verdict:'blocked',code:'CODING_MERGE_INDEPENDENT_UNVERIFIED',...(authority?{f1_required:true}:{})});
        if (writing) {
          const { rows: updated } = await db.query(
            `UPDATE tasks SET result = jsonb_set(result, '{independent_e2e}', $4::jsonb), updated_at = NOW()
             WHERE id = $1 AND status = 'in_progress' AND payload IS NOT DISTINCT FROM $2::jsonb
               AND result = $3::jsonb AND claimed_by IS NOT DISTINCT FROM $5
             RETURNING result->'independent_e2e' AS independent_e2e`,
            [task.id, task.payload, task.result, independent_e2e, task.claimed_by ?? null],
          );
          const saved = updated[0]?.independent_e2e;
          if (saved?.body !== independent_e2e.body || saved?.signature !== independent_e2e.signature) {
            return reply(409,{verdict:'blocked',code:'CODING_MERGE_INDEPENDENT_WRITE_UNCONFIRMED'});
          }
        }
        return reply(200,{...receipt,independent:proof,...(authority?{f1_required:true}:{})});
      }
      return reply(200,receipt);
      });
      if(result.dispatch){
        const worker=await dispatchQa({pool,...result.dispatch});
        return res.status(action==='start'?202:200).json({run_id:worker.run_id,status:worker.status,...(worker.status==='exited'?{exit_code:worker.exit_code}:{})});
      }
      return res.status(result.status).json(result.body);
    } catch (error) {
      if (error.code?.startsWith('F1_')) return res.status(error.status ?? 409).json({ verdict: 'blocked', code: error.code });
      return res.status(503).json({ verdict: 'blocked', code: 'CODING_MERGE_AUTHORITY_UNAVAILABLE' });
    }
  };
  const limiter = rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS);
  router.get('/f1-authority/registry', limiter, internalAuthOrLoopback, async (_req, res) => {
    try { res.json(await readF1Registry(pool)); }
    catch (error) { res.status(error.status ?? 503).json({ code: error.code ?? 'F1_REGISTRY_UNAVAILABLE' }); }
  });
  router.post('/f1-authority/sources', limiter, internalAuthOrLoopback, async (req, res) => {
    try { res.json(await registerF1AuthoritySource(pool, req.body, f1SourceOptions)); }
    catch (error) { res.status(error.status ?? 503).json({ code: error.code ?? 'F1_SOURCE_UNAVAILABLE' }); }
  });
  router.get('/candidate', limiter, internalAuthOrLoopback, candidate(false));
  router.get('/candidate/authority', limiter, internalAuthOrLoopback, candidate(true, 'authority'));
  router.get('/candidate/independent', limiter, internalAuthOrLoopback, candidate(true));
  router.post('/candidate/independent', limiter, internalAuthOrLoopback, candidate(true));
  router.post('/candidate/independent/start', limiter, internalAuthOrLoopback, candidate(true, 'start'));
  router.get('/candidate/independent/inspect', limiter, internalAuthOrLoopback, candidate(true, 'inspect'));
  return router;
}
