import {randomUUID} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {claimFoundationTask} from '../../workflow-foundation/claim.js';
import {startRun,finishRun} from '../../lib/task-run.js';
import {resolveFoundationRelease} from '../../workflow-foundation/registry.js';
import {foundationHttpFixture} from './workflow-foundation-http.js';

it('运行订阅只派同租户、同生产机器的最新整百批次，并发和重复轮询不重派', async () => {
  const {enqueueRunReviews,reviewSubscriptions}=await import('../../workflow-foundation/run-subscriptions.js');
  const tenant=randomUUID(), other=randomUUID(), machine='fixture-host';
  const source=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false});
  const {pool}=source;
  const envKey='CECELIA_RUN_REVIEW_SUBSCRIPTIONS';
  const previous=process.env[envKey];
  let target;
  try {
    const {registration,release}=await source.publish({environment:'production'});
    target=await foundationHttpFixture({nativeChallenge:true,nativeVerifier:false,
      sharedDatabase:source,revision:'c'.repeat(40)});
    target.definition.runtime.input_schema={
      type:'object',properties:{workflow_id:{type:'string'},through_run_id:{type:'string'}},
      required:['workflow_id','through_run_id'],additionalProperties:false,
    };
    const optimizer=await target.publish({environment:'production'});
    const config={tenant_id:tenant,machine_id:machine,workflow_id:optimizer.registration.workflow_id,
      release_id:optimizer.release.id};
    const subscribe=c=>{process.env[envKey]=JSON.stringify(c);};
    const dispatch=()=>enqueueRunReviews(pool,machine);
    const tasks=async()=> (await pool.query(
      "SELECT id,tenant_id,payload FROM tasks WHERE payload->>'source'='foundation_run_review'")).rows;
    subscribe([]);
    const unused={query:vi.fn()};
    await enqueueRunReviews(unused,machine);
    expect(unused.query).not.toHaveBeenCalled();
    expect(reviewSubscriptions()).toEqual([]);
    subscribe([config]);
    const {definition}=await resolveFoundationRelease(pool,{workflow_id:registration.workflow_id,release_id:release.id});
    async function add(tenantId,count) {
      const taskId=randomUUID();
      await pool.query("INSERT INTO tasks(id,title,status,task_type,tenant_id,payload) VALUES($1,'测试样本','completed','workflow_dispatch',$2,'{}')",[taskId,tenantId]);
      let runId;
      for(let i=0;i<count;i++) {
        runId=randomUUID();
        await startRun({taskId,runId,source:'commander-foundation',
          definition:{...definition,attempt_key:runId,actor:'commander-foundation'}},{pool});
        await finishRun({runId,status:'success',result:{run_report:{schema_version:1,status:'completed'}}},
          {pool,strict:true,emit:async()=>{}});
      }
      return runId;
    }
    await add(tenant,99);
    await add(other,1);
    await dispatch();
    expect(await tasks()).toEqual([]);
    const through=await add(tenant,1);
    await add(tenant,1);
    await enqueueRunReviews(pool,'other-machine');
    subscribe([{...config,machine_id:'other-machine'}]);
    await enqueueRunReviews(pool,'other-machine');
    subscribe([{...config,workflow_id:registration.workflow_id,release_id:release.id}]);
    await dispatch();
    expect(await tasks()).toEqual([]);
    subscribe([{...config,release_id:release.id}]);
    await expect(dispatch()).rejects.toMatchObject({code:'foundation_release_workflow_missing'});
    expect(await tasks()).toEqual([]);
    await add(other,99);
    // 一个租户的发布失配时，另一租户仍须能派单。
    subscribe([{...config,tenant_id:other,release_id:release.id},config]);
    const concurrent=await Promise.allSettled([dispatch(),dispatch()]);
    // 晚到的轮询已看不到正常租户的已提交批次，只剩失配路由。
    const mismatch={code:'foundation_release_workflow_missing',status:409};
    await expect(dispatch()).rejects.toMatchObject(mismatch);
    subscribe([config]);
    expect(await dispatch()).toBeNull();
    const saved=await tasks();
    expect(saved).toHaveLength(1);
    const created=[];
    for(const result of concurrent){
      if(result.status==='rejected'){
        expect(result.reason).toMatchObject(mismatch);
      }else{
        expect(result.value.task.id).toBe(saved[0].id);
        created.push(result.value.created);
      }
    }
    expect(created.sort()).toEqual(created.length===2?[false,true]:[true]);
    expect(saved[0]).toMatchObject({tenant_id:tenant,payload:{
      workflow_key:target.key,requires_native_agent:true,
      workflow_input:{workflow_id:registration.workflow_id,through_run_id:through},
      workflow_definition:{release_id:optimizer.release.id},
    }});
    expect(saved[0].payload).not.toHaveProperty('notion_page_id');
    const take=()=>claimFoundationTask(pool,{machine_id:machine,task_id:saved[0].id});
    const {job}=await take();
    expect(job.input.__run_insights).toMatchObject({
      sample_size:100,workflow_id:registration.workflow_id,through_run_id:through,
    });
    await add(tenant,1);
    expect((await take()).job.input).toEqual(job.input);
  } finally {
    if(previous===undefined)delete process.env[envKey]; else process.env[envKey]=previous;
    await target?.close();
    await source.close();
  }
},60000);
