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
