import { expect } from 'vitest';

export async function assertAudioPlanControllerFieldsRejected({ post, route, body, count }) {
  const fields = [
    { commander_protocol: 'commander-v2' },
    { commander_protocol: 'commander-foundation-v1' },
    { foundation_request: {} },
    { headed_takeover: { generation: 'unregistered', session_id: 'unregistered' } },
  ];
  const before = await Promise.all([count('tasks'), count('work_routing_receipts')]);
  const results = [];
  for (const field of fields) {
    const response = await post(route, { ...body, payload: { ...body.payload, ...field } });
    results.push({ status: response.status, error: response.body.error });
  }
  expect({
    results,
    after: await Promise.all([count('tasks'), count('work_routing_receipts')]),
  }).toEqual({
    results: fields.map(() => ({ status: 400, error: 'audio_source_plan_request_invalid' })),
    after: before,
  });
}
