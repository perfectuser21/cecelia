import { expect } from 'vitest';
import { assertDispatchRoutingReceipt } from '../../lib/dispatch-receipt-authority.js';
import { directorRequestOptions } from '../../workflow-foundation/director.js';

export async function verifyExplicitModel(pool, row) {
  const receipt = (await pool.query('SELECT * FROM work_routing_receipts WHERE id=$1', [row.payload.routing_receipt_id])).rows[0];
  expect(assertDispatchRoutingReceipt(row, receipt)).toBe(true);
  expect(receipt.evidence.director_model_selection).toEqual({ model: 'gpt-6.1-terra', reasoning_effort: 'high', coding_task_type: 'general' });
  expect(() => assertDispatchRoutingReceipt({ ...row, payload: { ...row.payload, reasoning_effort: 'xhigh' } }, receipt)).toThrow('route_violation');
  expect(directorRequestOptions(row.payload)).toEqual({ model: 'gpt-6.1-terra', reasoning_effort: 'high' });
  expect(directorRequestOptions({ ...row.payload, reasoning_effort: 'medium' })).toBeNull();
}

export async function verifyTypedModel({ fixture, send, pool, row, requestId }) {
  fixture.env.DIRECTOR_CODING_MODEL_BY_TYPE = JSON.stringify({ review: 'gpt-6.2-sol', test: 'gpt-6.1-sol' });
  fixture.env.DIRECTOR_CODING_REASONING_BY_TYPE = JSON.stringify({ feature: 'medium', review: 'xhigh' });
  const separate = await send('coding', { request_id: requestId, title: '其他项目复用请求号', coding_task_type: 'review' });
  expect(separate).toMatchObject({ outcome: 'queued' });
  const { rows: [other] } = await pool.query('SELECT payload FROM tasks WHERE id=$1', [separate.task_id]);
  expect(other.payload.director_coding_scope.status).toBe('serial');
  expect(other.payload).toMatchObject({ model: 'gpt-6.2-sol', reasoning_effort: 'xhigh', coding_task_type: 'review' });
  const selectionReceipt = (await pool.query('SELECT * FROM work_routing_receipts WHERE id=$1', [other.payload.routing_receipt_id])).rows[0];
  expect(selectionReceipt.evidence.director_model_selection).toEqual({model:'gpt-6.2-sol',reasoning_effort:'xhigh',coding_task_type:'review'});
  fixture.env.DIRECTOR_CODING_MODEL_BY_TYPE = JSON.stringify({ review: 'gpt-6.1-sol' });
  fixture.env.DIRECTOR_CODING_REASONING_BY_TYPE = '{}';
  expect(await send('coding',{ request_id: requestId, title:'其他项目复用请求号', coding_task_type:'review' }))
    .toMatchObject({outcome:'duplicate',task_id:separate.task_id});
  const stored=(await pool.query('SELECT * FROM tasks WHERE id=$1',[separate.task_id])).rows[0];
  expect(stored.payload).toEqual(other.payload);
  expect(assertDispatchRoutingReceipt(stored,selectionReceipt)).toBe(true);
  for(const model of ['gpt-6.1-sol','gpt-6.1-terra','gpt-6-astra']) {
    expect(()=>assertDispatchRoutingReceipt({...stored,payload:{...stored.payload,model}},selectionReceipt)).toThrow('route_violation');
  }
  const { director_request_options: omittedOptions, ...tampered } = other.payload;
  expect(omittedOptions).toEqual({ coding_task_type: 'review' });
  const missing={...selectionReceipt,evidence:{...selectionReceipt.evidence}};
  delete missing.evidence.director_model_selection;
  expect(()=>assertDispatchRoutingReceipt({...stored,payload:tampered},missing)).toThrow('route_violation');
  expect(() => assertDispatchRoutingReceipt({ ...row, id: separate.task_id, payload: { ...tampered, reasoning_effort: 'medium' } }, selectionReceipt)).toThrow('route_violation');
}

export async function verifyModelPriority(pool,env,send) {
  const modelMap=env.DIRECTOR_CODING_MODEL_BY_TYPE, effortMap=env.DIRECTOR_CODING_REASONING_BY_TYPE;
  async function check(title,options,model,reasoning_effort) {
    const response=await send(title,options);
    expect(response).toMatchObject({outcome:'queued'});
    const {rows:[row]}=await pool.query(`SELECT t.payload,r.evidence->'director_model_selection' AS bound
      FROM tasks t JOIN work_routing_receipts r ON r.task_id=t.id AND r.id::text=t.payload->>'routing_receipt_id'
      WHERE t.id=$1`,[response.task_id]);
    expect(row.bound).toEqual({model,reasoning_effort,coding_task_type:options.coding_task_type??'general',...(options.service_tier&&{service_tier:options.service_tier})});
    expect(row.payload).toMatchObject({...row.bound,director_request_options:options});
    expect(directorRequestOptions(row.payload)).toEqual(options);
  }
  const review={coding_task_type:'review'};
  try {
    delete env.DIRECTOR_CODING_MODEL_BY_TYPE;
    delete env.DIRECTOR_CODING_REASONING_BY_TYPE;
    await check('默认开发',{},'gpt-6.1-terra','medium');
    await check('测试默认',{coding_task_type:'test'},'gpt-6.1-terra','medium');
    await check('审查默认',review,'gpt-6.1-terra','medium');
    await check('仅指定推理',{...review,reasoning_effort:'high'},'gpt-6.1-terra','high');
    await check('仅指定模型',{...review,model:'gpt-6.2-sol'},'gpt-6.2-sol','medium');
    env.DIRECTOR_CODING_MODEL_BY_TYPE=JSON.stringify({review:'gpt-6.1-sol'});
    await check('仅配置模型',review,'gpt-6.1-sol','medium');
    env.DIRECTOR_CODING_REASONING_BY_TYPE=JSON.stringify({review:'xhigh'});
    await check('指定模型优先',{...review,model:'gpt-6.1-terra'},'gpt-6.1-terra','xhigh');
    await check('指定强度优先',{...review,reasoning_effort:'medium'},'gpt-6.1-sol','medium');
    await check('仅加速',{service_tier:'fast'},'gpt-6.1-terra','medium');
    for(const model of ['gpt-6.3-astra','gpt-6.2-astra','gpt-6-astra']) {
      await check('仅模型'+model,{model},model,'medium');
      await check('高速'+model,{...review,model,service_tier:'fast'},model,'xhigh');
    }
    for(const service_tier of ['ultrafast','priority',null]) {
      expect(await send('越界速度',{service_tier})).toMatchObject({error:'director_input_invalid'});
    }
    expect(await send('越界模型',{model:'gpt-6.1-astra'})).toMatchObject({error:'director_input_invalid'});
    expect(await send('自报派工',{director_model_selection:{}})).toMatchObject({error:'director_input_invalid'});
    for(const mapping of [{review:'gpt-6-astra'},{unknown:'gpt-6.1-sol'}]) {
      env.DIRECTOR_CODING_MODEL_BY_TYPE=JSON.stringify(mapping);
      expect((await send('越界配置',review)).outcome).not.toBe('queued');
    }
    expect((await pool.query("SELECT id FROM tasks WHERE title='越界配置'")).rowCount).toBe(0);
  } finally {
    for(const [key,value] of Object.entries({DIRECTOR_CODING_MODEL_BY_TYPE:modelMap,DIRECTOR_CODING_REASONING_BY_TYPE:effortMap})) {
      if(value===undefined)delete env[key];else env[key]=value;
    }
  }
}
