import {bootstrapInfraRegistry} from '../lib/infra-registry-bootstrap.js';
import {PATROL_SCOPE} from '../lib/device-patrol-admission.js';
import {bootstrapPatrolScope,exportPatrolAdmissionSnapshot} from '../lib/device-patrol-registration.js';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import defaultPool from '../db.js';
import { internalAuthOrLoopback } from '../middleware/internal-auth.js';
import { exportImplementationSnapshot,refreshImplementationSnapshot,registerImplementationRepository } from '../lib/implementation-ci-snapshot.js';
import { advanceCanvasBatchSource, readCanvasSourceTransitions } from '../lib/canvas-batch-source-registration.js';
import { migrateClaimedCanvasTask, readCanvasTaskMigrationContext } from '../lib/canvas-batch-source-task-migration.js';
import { registerCanvasStorageSource } from '../lib/canvas-storage-source.js';
import {
  CANVAS_ASSET_DETAILS_SCOPE, CANVAS_CUMULATIVE_BROWSER_SCOPE, CANVAS_LIVE_CAPACITY_SCOPE,
  CANVAS_LIVE_CAPACITY_V2_SCOPE,
  CANVAS_MASHUP_FIFTEEN_SCOPE, CANVAS_SHARED_ASSETS_SCOPE, CANVAS_STAGING_WAN_RECOVERY_SCOPE,
  CANVAS_MASHUP_OUTPUT_ACTIONS_SCOPE,
  CANVAS_FAILED_BACKUP_RETENTION_SCOPE,
} from '../lib/canvas-storage-policy.js';
import { canvasSourceFailure } from '../lib/canvas-batch-source-policy.js';
import { AUDIO_SOURCE_ACTOR } from '../lib/audio-source-plan-policy.js';
import { readAudioSourcePlan, registerAudioSourcePlan } from '../lib/audio-source-plan-registration.js';

export function createImplementationCiRouter({pool=defaultPool,refreshOptions,bootstrapOptions,canvasGitOptions,audioGitOptions}={}){
  const router=Router();
  router.use(rateLimit({windowMs:60000,limit:120,standardHeaders:'draft-7',legacyHeaders:false}));
  router.use(rateLimit({windowMs:60000,limit:60,standardHeaders:'draft-7',legacyHeaders:false,skip:req=>req.method!=='POST'}));
  router.use(internalAuthOrLoopback);
  const send=handler=>async(req,res)=>{try{res.json({snapshot:await handler(req)});}catch(error){
    const status=Number.isInteger(error.status)?error.status:500;
    res.status(status).json({error:{code:error.code||'IMPLEMENTATION_CI_INTERNAL_ERROR',message:status===500?'CI快照处理失败':error.message}});
  }};
  const canvas = (status, handler) => async (req, res) => {
    if (req.headers['x-tenant-id']) {
      return res.status(400).json({ error: { code: 'canvas_source_global_scope_required' } });
    }
    try {
      const result = await handler(req);
      return res.status(result.replayed ? 200 : status).json(result);
    } catch (error) {
      return res.status(error.status ?? 500).json({
        error: { code: error.status ? error.code : 'IMPLEMENTATION_CI_INTERNAL_ERROR' },
      });
    }
  };
  router.post('/canvas-storage/source', canvas(201, req => registerCanvasStorageSource(pool, req.body, canvasGitOptions)));
  router.post('/canvas-shared-assets/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_SHARED_ASSETS_SCOPE)));
  router.post('/canvas-staging-wan-release-recovery/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_STAGING_WAN_RECOVERY_SCOPE)));
  router.post('/canvas-cumulative-browser-storage/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_CUMULATIVE_BROWSER_SCOPE)));
  router.post('/canvas-asset-library-details/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_ASSET_DETAILS_SCOPE)));
  router.post('/canvas-mashup-fifteen/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_MASHUP_FIFTEEN_SCOPE)));
  router.post('/canvas-live-capacity/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_LIVE_CAPACITY_SCOPE)));
  router.post('/canvas-live-capacity-v2/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_LIVE_CAPACITY_V2_SCOPE)));
  router.post('/canvas-mashup-output-actions/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_MASHUP_OUTPUT_ACTIONS_SCOPE)));
  router.post('/canvas-failed-backup-retention/source', canvas(201, req =>
    registerCanvasStorageSource(pool, req.body, canvasGitOptions, CANVAS_FAILED_BACKUP_RETENTION_SCOPE)));
  router.post('/canvas-source/advance', canvas(201, req => advanceCanvasBatchSource(pool, req.body, canvasGitOptions)));
  router.get('/canvas-source/transition', canvas(200, async () => {
    const [transition] = await readCanvasSourceTransitions(pool);
    if (!transition) throw canvasSourceFailure('canvas_source_transition_not_found', 404);
    return transition;
  }));
  router.get('/canvas-source/transitions', canvas(200, async () => ({
    transitions: await readCanvasSourceTransitions(pool),
  })));
  router.get('/canvas-source/tasks/:taskId/migration-context', canvas(200,
    req => readCanvasTaskMigrationContext(pool, req.params.taskId)));
  router.post('/canvas-source/tasks/:taskId/migrate', canvas(201,
    req => migrateClaimedCanvasTask(pool, req.params.taskId, req.body)));
  const audio = handler => async (req, res) => {
    if (!process.env.CECELIA_INTERNAL_TOKEN) {
      return res.status(503).json({ error: { code: 'INTERNAL_AUTH_NOT_CONFIGURED' } });
    }
    if (Object.hasOwn(req.headers, 'x-tenant-id')) {
      return res.status(400).json({ error: { code: 'audio_source_global_scope_required' } });
    }
    if (req.get('X-Session-Id') !== AUDIO_SOURCE_ACTOR) {
      return res.status(403).json({ error: { code: 'audio_source_actor_mismatch' } });
    }
    try {
      const result = await handler(req);
      return res.status(result.replayed === false ? 201 : 200).json(result);
    } catch (error) {
      return res.status(error.status ?? 500).json({
        error: { code: error.status ? error.code : 'IMPLEMENTATION_CI_INTERNAL_ERROR' },
      });
    }
  };
  router.post('/audio-source/plans', audio(req => registerAudioSourcePlan(pool, req.body, audioGitOptions)));
  router.get('/audio-source/plans/:requestId', audio(async req => ({
    receipt: await readAudioSourcePlan(pool, req.params.requestId),
  })));
  router.post('/infra/bootstrap',async(req,res)=>{try{
    if(req.headers['x-tenant-id'])return res.status(400).json({error:{code:'INFRA_BOOTSTRAP_GLOBAL_SCOPE_REQUIRED'}});
    const result=await bootstrapInfraRegistry(pool,req.body,bootstrapOptions);
    res.status(result.replayed?200:201).json(result);
  }catch(error){res.status(error.status||500).json({error:{code:error.status?error.code:'INFRA_BOOTSTRAP_FAILED'}});}});
  router.post('/repositories',async(req,res)=>{try{const result=await registerImplementationRepository(pool,req.body,{canvasGitOptions});res.status(result.created?201:200).json(result);}catch(error){res.status(error.status||500).json({error:{code:error.code||'IMPLEMENTATION_CI_INTERNAL_ERROR',message:error.status?error.message:'repo登记失败'}});}});
  router.post('/device-patrol/bootstrap',async(req,res)=>{try{const result=await bootstrapPatrolScope(pool,req.body);res.status(result.created?201:200).json(result);}catch(error){res.status(error.status||500).json({error:{code:error.code||'PATROL_BOOTSTRAP_FAILED',message:error.status?error.message:'巡查来源登记失败'}});}});
  router.get('/runtime-source',(_req,res)=>res.status(410).json({error:{code:'IMPLEMENTATION_CI_FACTORY_COLLECTION_RETIRED',message:'工厂消费者来源采集已退役'}}));
  router.get('/snapshot',send(req=>req.query.scope===PATROL_SCOPE?exportPatrolAdmissionSnapshot(pool,req.query):exportImplementationSnapshot(pool,req.query)));
  router.post('/refresh',send(req=>refreshImplementationSnapshot(pool,req.body,refreshOptions)));
  return router;
}
export default createImplementationCiRouter;
