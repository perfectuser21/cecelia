import {createOperatorFoundationTask} from '../workflow-foundation/operator-intake.js';
import {tenantBoard} from '../workflow-foundation/coordination-board.js';
import {registryFromEnvironment} from '../workflow-foundation/coordination-runtime.js';
import {idleReviewPoll} from '../workflow-foundation/run-memory.js';
import {setFoundationRuntimeStatus} from '../workflow-foundation/runtime-status.js';
import {failFoundationPreflight} from '../workflow-foundation/preflight.js';
import {Router,json} from 'express';
import {rateLimit} from 'express-rate-limit';
import {TASK_MUTATION_RATE_LIMIT_OPTIONS} from './task-mutation-rate-limit.js';
import defaultPool from '../db.js';
import {internalAuth,internalAuthOrLoopback} from '../middleware/internal-auth.js';
import { directorCatalog, directorRequest, directorTask } from '../workflow-foundation/director.js';
import {listFoundationCatalog,createFoundationTask} from '../workflow-foundation/registry.js';
import {claimFoundationTask,prepareFoundationTask,resumePreclaimTask} from '../workflow-foundation/claim.js';
import {attestStandaloneNotionTask,authorizeStandaloneOutreach,claimStandaloneNotionTask,finishStandaloneNotionTask} from '../workflow-foundation/standalone-notion.js';
import {attestBilibiliVerification,createBilibiliVerificationTask} from '../workflow-foundation/standalone-bilibili.js';
import {reconcileFoundationTask} from '../workflow-foundation/reconcile.js';
import {reportFoundationActivityProgress} from '../workflow-foundation/activity-progress.js';
export function createDirectorCatalogRouter({ pool = defaultPool, services = {} } = {}) {
  const router = Router();
  router.get('/director/catalog', rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS), async (req, res) => {
    try {
      res.json(await directorCatalog(pool, req.query, services.env));
    } catch (error) {
      res.status(error.status ?? 500).json({ error: 'director_catalog_unavailable' });
    }
  });
  return router;
}
export function createWorkflowFoundationRouter({pool=defaultPool,services={}}={}){
 const router=Router();router.use(rateLimit(TASK_MUTATION_RATE_LIMIT_OPTIONS),internalAuthOrLoopback,json({limit:'2mb'}));
 const handle=fn=>async(req,res)=>{try{const result=await fn(req);res.status(result.created?201:200).json(result);}catch(error){res.status(error.status??500).json({error:error.code??'foundation_unavailable'});}};
 const operator=(req,res,next)=>process.env.CECELIA_INTERNAL_TOKEN
  ? internalAuth(req,res,next):res.status(503).json({error:'bilibili_verification_auth_unconfigured'});
 router.post('/workflows/:id/runtime-status',handle(req=>setFoundationRuntimeStatus(pool,req.params.id,req.body)));
 router.post('/coordination/:tenant/:request/confirm',
  (req,res,next)=>process.env.CECELIA_INTERNAL_TOKEN?internalAuth(req,res,next):res.status(503).json({error:'coordination_auth_unconfigured'}),
  handle(req=>tenantBoard(pool,registryFromEnvironment(),req.params.tenant).confirm(req.params.request,req.body)));
 router.get('/director/requests/:request_id',handle(req=>directorTask(pool,req.query,req.params.request_id)));
 router.post('/director/requests',handle(req=>directorRequest(pool,req.body,services.env)));
 router.get('/catalog',handle(()=>listFoundationCatalog(pool)));
 router.post('/tasks',handle(req=>createFoundationTask(pool,req.body,services)));
 router.post('/operator/tasks',
  (req,res,next)=>process.env.CECELIA_INTERNAL_TOKEN?internalAuth(req,res,next):res.status(503).json({error:'operator_foundation_auth_unconfigured'}),
  handle(req=>createOperatorFoundationTask(pool,req.body,services)));
 router.post('/standalone/claim',handle(req=>claimStandaloneNotionTask(pool,req.body)));
 router.post('/standalone/outreach/authorize',
  (req,res,next)=>process.env.CECELIA_INTERNAL_TOKEN?internalAuth(req,res,next):res.status(503).json({error:'standalone_outreach_auth_unconfigured'}),
  handle(req=>authorizeStandaloneOutreach(pool,req.body)));
 router.post('/standalone/attest',handle(req=>attestStandaloneNotionTask(pool,req.body)));
 router.post('/standalone/finish',handle(req=>finishStandaloneNotionTask(pool,req.body)));
 router.post('/standalone/bilibili-verify-existing',operator,handle(req=>createBilibiliVerificationTask(pool,req.body)));
 router.post('/standalone/attest-bilibili-verify-existing',operator,handle(req=>attestBilibiliVerification(pool,req.body)));
 const reviewIdle = idleReviewPoll(pool);
 router.post('/claim',handle(async req=>{
  const result=await claimFoundationTask(pool,req.body,services);
  await reviewIdle(req.body,result);
  return result;
 }));
 router.post('/tasks/:id/resume-preclaim',
  (req,res,next)=>process.env.CECELIA_INTERNAL_TOKEN?internalAuth(req,res,next):res.status(503).json({error:'foundation_recovery_auth_unconfigured'}),
  handle(req=>resumePreclaimTask(pool,req.params.id,req.body)));
 router.post('/tasks/:id/ready',handle(req=>prepareFoundationTask(pool,req.params.id,req.body)));
 router.post('/tasks/:id/activity-progress',
  (req,res,next)=>process.env.CECELIA_INTERNAL_TOKEN?internalAuth(req,res,next):res.status(503).json({error:'foundation_activity_progress_auth_unconfigured'}),
  handle(req=>reportFoundationActivityProgress(pool,req.params.id,req.body)));
 router.post('/tasks/:id/preflight-failed',handle(req=>failFoundationPreflight(pool,req.params.id,req.body)));
 router.post('/tasks/:id/reconcile',handle(req=>reconcileFoundationTask(pool,req.params.id,req.body,services)));
 return router;
}
