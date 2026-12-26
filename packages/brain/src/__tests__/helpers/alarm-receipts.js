import { expect } from 'vitest';

export async function checkAlarmReceipts(client, id, read, buildAlarmsPayload, acceptedAt) {
  const check = async (receipt, expected, failed = false) => {
    await client.query('UPDATE tasks SET status=$1 WHERE id=$2', [failed ? 'failed' : 'completed', id]);
    await client.query("UPDATE task_runs SET status=$1, result=$2 WHERE run_id='second'",
      [failed ? 'failed' : 'success', { business_receipt: receipt }]);
    const stored = await read();
    const { alarms, summary } = await buildAlarmsPayload(client);
    const alarm = alarms.find(a => a.name === '每日建议');
    expect(alarm.last_status).toBe(expected);
    expect(alarm.last_state).toBe(stored.last_state);
    expect(alarm.last_success_at).toBeNull();
    expect(summary.by_status[expected]).toBe(alarms.filter(a => a.last_status === expected).length);
  };
  await check({ status: '待核' }, '待核');
  await check({ status: '已接力' }, '已接力');
  await check({ status: '业务阻断' }, '业务阻断', true);
  await check({ status: '业务阻断', run_id: 'first' }, '失败', true);
  await check({ status: 'success', taskId: 'other' }, '未验收');
  await check({ status: 'success', run_id: 'second', runId: 'first' }, '未验收');
  await check({ status: 'unknown' }, '未验收');
  await client.query('UPDATE tasks SET result=$1 WHERE id=$2', [{ script: { run_id: 'second', stdout: 'success' } }, id]);
  await check(null, '未验收');
  await client.query('UPDATE tasks SET result=$1 WHERE id=$2', [{ script: { run_id: 'first' } }, id]);
  await check({ status: 'completed' }, '未验收');
  await client.query("UPDATE tasks SET result='{}' WHERE id=$1", [id]);
  await client.query("UPDATE task_runs SET result='{}' WHERE run_id='second'");
  const legacy = run_id => client.query('UPDATE tasks SET result=$1 WHERE id=$2',
    [{ script: { run_id, stdout: '{"status":"completed"}' } }, id]);
  await legacy('first');
  expect(await read()).toMatchObject({ last_state: 'unconfirmed', last_success_at: null });
  await legacy('second');
  expect(await read()).toMatchObject({ last_state: 'accepted', last_success_at: acceptedAt });
}
