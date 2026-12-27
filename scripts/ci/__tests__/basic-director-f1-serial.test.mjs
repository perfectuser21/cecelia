import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

import { directorCodingRoutingRequest } from '../../../packages/brain/src/workflow-foundation/director.js';

test('缺少请求级精确授权的 F1 路由保持串行', () => {
  const request = {
    request_id: randomUUID(),
    title: '宽泛 F1 请求',
    goal: '验证串行路由',
    depends_on: [],
  };
  const grant = { coding: { map_node: 'F1' } };
  const context = {
    sourceId: `director:area:project:${request.request_id}`,
    metadata: {},
    task: {},
  };

  const routed = directorCodingRoutingRequest(request, grant, context);

  assert.deepEqual(routed.metadata.director_coding_scope, {
    status: 'serial',
    gap: 'request_binding_missing',
    map_node: 'F1',
    resolver: 'director-exact-scope-v1',
  });
  assert.deepEqual(routed.map_scope_hint, ['F1']);
});
