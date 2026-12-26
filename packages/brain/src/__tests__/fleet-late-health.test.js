import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { legacyRecords } from '../execution-directory/legacy-policy.js';
import { directory } from '../execution-directory/directory.js';
import { evaluateBaseAdmission } from '../orchestrator/fleet-node/node-admission.js';
import { getRemoteCapacity, startFleetRefresh, stopFleetRefresh } from '../fleet-resource-cache.js';
import { completeReport } from './helpers/fleet-config-fs-fixture.js';

it('周期采样在五秒撤销容量，同一 HTTP 请求迟到且完整准入后恢复', async () => {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const [node] = legacyRecords({ env: { FLEET_WORKER_US_MAC_M4_URL: `http://127.0.0.1:${server.address().port}` } });
    await directory.refresh({ pool: { query: async () => ({ rows: [node] }) } });
    let requests = 0;
    server.on('request', () => { requests++; });
    const request = once(server, 'request');
    startFleetRefresh();
    const [req, res] = await request;
    expect(req.url).toBe('/health');
    expect(req.headers['x-cecelia-script-pressure']).toBeUndefined();
    await delay(5200);
    const capacity = () => getRemoteCapacity(node.canonical_id);
    expect(capacity()).toMatchObject({ online: false, effectiveSlots: 0, physicalCapacity: 0 });
    const report = completeReport(node.profile, {
      resources: { cpu_cores: 12, memory_bytes: 32 * 1024 ** 3, cpu_pressure_percent: 10, memory_pressure_percent: 15 },
    });
    expect(evaluateBaseAdmission(report, { profile: node.profile, nowMs: Date.now() }).reasons).toEqual([]);
    await delay(270);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(report));
    expect(res.destroyed).toBe(false);
    await vi.waitFor(() => expect(capacity().effectiveSlots).toBeGreaterThan(0));
    expect(requests).toBe(1);
  } finally {
    stopFleetRefresh();
    server.closeAllConnections();
    server.close();
  }
}, 10000);
