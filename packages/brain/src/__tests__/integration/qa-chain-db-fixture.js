import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {afterAll,beforeAll,expect} from 'vitest';
import {privatePgConfig,verifyPrivatePg} from '../../../../../scripts/ci/private-pg-contract.mjs';
import {createRoutedTask} from '../../work-routing-store.js';
import {seedActiveF1} from '../fixtures/work-routing-fixture.js';
import author from '../../../scripts/fleet-worker/qa-author-contract.cjs';
import {recordCodingQaFailure} from '../../lib/coding-qa-failure.js';
const schema='registered_qa_author_'+randomUUID().replaceAll('-','');
let admin, pool;
beforeAll(async () => {
  const database=process.env.DB_NAME || 'cecelia_scratch';
  if (database!=='cecelia_scratch' && !(database==='cecelia_test' && process.env.CI==='true')) throw Error('仅限隔离测试库');
  const config={database,host:process.env.DB_HOST || '/tmp',user:process.env.DB_USER || process.env.USER,
    port:Number(process.env.DB_PORT || 5432),password:process.env.DB_PASSWORD || ''};
  admin=new pg.Client(config); await admin.connect();
  expect((await admin.query('SELECT current_database() AS name')).rows[0].name).toBe(database);
  if (process.env.CECELIA_PRIVATE_PG_OWNER) {
    pool=new pg.Pool(privatePgConfig());
    await verifyPrivatePg(pool);
  } else {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool=new pg.Pool({...config,options:`-c search_path=${schema}`});
    for (const table of ['tasks','task_runs','task_events','device_locks','work_routing_receipts','cecelia_events','initiative_runs','map_scope_repositories',
      'map_projection_runs','map_projection_nodes','map_manifest_versions','decisions']) {
      await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
  }
  await pool.query("INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config) VALUES('qa','zenithjoy-skills','git-v1',jsonb_build_object('source_repo','perfectuser21/zenithjoy-skills')) ON CONFLICT DO NOTHING");
  await seedActiveF1(pool,'qa','F1');
});
afterAll(async () => {
  await pool?.end();
  if (admin) {if (!process.env.CECELIA_PRIVATE_PG_OWNER) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end();}
});

export async function fixture() {
  const development=randomUUID(), repo='perfectuser21/zenithjoy-skills';
  const base='a'.repeat(40),head='b'.repeat(40),criteria=['读回应用实际配置'];
  const candidate={repo,base,head,pr:2,url:`https://github.com/${repo}/pull/2`};
  const created=await createRoutedTask(pool,{source:'api',source_id:development,title:'独立验收夹具 '+development,
    mutation_intent:'write',declared_change_kind:'new_capability',repo_hint:repo,map_scope_hint:['F1'],
    branch:'cp-qa-author-'+development, base_sha:base,metadata:{current_run_id:development},
    task:{executor_kind:'external-worker'}},[{repo:'zenithjoy-skills',aliases:[repo],managed_coding_repo:repo}]);
  const id=created.task_id;
  const result={coding_pathway_selection:{acceptance:criteria},ship_candidate:{task_id:id,pr_state:'OPEN',actor:'coder',
    merged:false,pr_number:2,pr_url:candidate.url,head_sha:head,repo}};
  const get=async()=> (await pool.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
  await pool.query("UPDATE tasks SET status='in_progress',claimed_by='coder',result=$2 WHERE id=$1",[id,result]);
  const worker={repo,development_run_id:development,run_id:randomUUID(),criteria_sha256:author.criteriaDigest(criteria),
    status:'exited',exit_code:78};
  await recordCodingQaFailure(pool,await get(),candidate,worker);
  return {id,get,candidate,worker,task:await get()};
}


export const getPool=()=>pool;
