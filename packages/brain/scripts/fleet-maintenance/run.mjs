import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { assessFleet } from './agent.mjs';
import { probeFleet } from './host-probes.mjs';
import { applyApprovedFileAction } from './file-actions.mjs';

const RECEIPT_KEY = 'fleet_maintenance';
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function brainClient(baseUrl, fetchImpl) {
  const base = new URL(baseUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if ((base.protocol !== 'https:' && !(loopback && base.protocol === 'http:'))
      || base.username || base.password || base.search || base.hash) {
    throw new Error('Brain 地址须为本机 HTTP 或已认证 HTTPS 入口');
  }
  return async (path, method = 'GET', body) => {
    const response = await fetchImpl(new URL('/api/brain/' + path, base), {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Brain ${method} HTTP ${response.status}`);
    return response.json();
  };
}

export async function runFleetTask({
  taskId, apiKey, baseUrl = 'http://localhost:5221',
  fetchImpl = fetch, probe = probeFleet, assess = assessFleet, approvedActions,
}) {
  if (!TASK_ID.test(taskId ?? '')) throw new Error('需要有效的 Brain 任务 ID');
  const brain = brainClient(baseUrl, fetchImpl);
  const request = (suffix, ...args) => brain('tasks/' + suffix, ...args);
  const task = await request(taskId);
  const isFleetRequest = task.payload?.fleet_maintenance === true
    || task.result?.fleet_maintenance_request === true;
  if (task.id !== taskId || !isFleetRequest) {
    throw new Error('原单不属于四机维护工作');
  }
  if (task.status === 'completed' && task.result?.[RECEIPT_KEY]) return task.result[RECEIPT_KEY];
  if (!apiKey) throw new Error('执行器未配置 Agents API 项目密钥');
  if (task.status !== 'queued' || task.claimed_by) {
    throw new Error('原单已在执行或需要核对失败结果');
  }

  const actor = `fleet-maintenance:${randomUUID()}`;
  const claim = await request(taskId + '/claim', 'POST', { claimer: actor, executor_kind: 'headed-session' });
  if (claim.id !== taskId || claim.claimed_by !== actor) throw new Error('Brain 任务认领未读回');
  await request(taskId, 'PATCH', { status: 'in_progress' });
  const startedAt = new Date().toISOString();
  let snapshots;
  let analysis;
  try {
    snapshots = await probe();
    analysis = await assess({ snapshots, apiKey, approvedActions });
  } catch (error) {
    // Record measurements that were already obtained, even when the Agent fails.
    await request(taskId, 'PATCH', {
      status: 'failed',
      result: { [RECEIPT_KEY]: {
        actor, startedAt, finishedAt: new Date().toISOString(), snapshots: snapshots ?? [],
        status: 'assessment_failed', appliedActions: error.appliedActions ?? [],
      } },
    });
    throw error;
  }
  const receipt = {
    actor,
    startedAt,
    finishedAt: new Date().toISOString(),
    snapshots,
    analysis,
    status: snapshots.every(item => item.status === 'ok') ? 'all_hosts_read' : 'partial',
    appliedActions: analysis.actions ?? [],
  };
  await request(taskId, 'PATCH', { status: 'completed', result: { [RECEIPT_KEY]: receipt } });
  const confirmed = await request(taskId);
  if (confirmed.status !== 'completed' || confirmed.result?.[RECEIPT_KEY]?.actor !== actor) {
    throw new Error('Brain 尚未读回本次巡检回执');
  }
  return confirmed.result[RECEIPT_KEY];
}

export async function consumeFleetSchedule({ scheduleId, baseUrl = 'http://localhost:5221', fetchImpl = fetch, ...options }) {
  if (!TASK_ID.test(scheduleId ?? '')) throw new Error('需要有效的 Brain 定时任务 ID');
  const request = brainClient(baseUrl, fetchImpl);
  const schedules = await request('recurring-tasks');
  const schedule = schedules.find(item => String(item.id) === scheduleId);
  if (schedule?.template?.payload?.fleet_maintenance !== true) {
    throw new Error('指定定时任务未登记为四机维护');
  }
  if (!schedule.is_active) return { status: 'schedule_inactive' };
  const title = schedule.template.title || schedule.title;
  // The summary exposes titles for narrowing; the task payload is checked for identity.
  for (let offset = 0; offset < 1000; offset += 100) {
    const rows = await request('tasks?status=queued&task_type=research&limit=100&offset=' + offset);
    for (const row of rows.filter(item => item.title.startsWith(title) && !item.claimed_by)) {
      const task = await request('tasks/' + row.id);
      if (task.payload?.fleet_maintenance === true && String(task.payload.recurring_task_id) === scheduleId) {
        return runFleetTask({ ...options, taskId: task.id, baseUrl, fetchImpl });
      }
    }
    if (rows.length < 100) break;
  }
  return { status: 'no_queued_task' };
}

async function loadApprovedActions(path) {
  if (!path) return new Map();
  const stat = await lstat(path);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 16_384) {
    throw new Error('处置批准文件须为当前执行账号的私有普通文件');
  }
  const entries = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(entries) || entries.length > 4) throw new Error('本轮处置批准最多四项');
  const approved = new Map();
  for (const descriptor of entries) {
    const { id } = descriptor ?? {};
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id ?? '') || approved.has(id)) throw new Error('处置 ID 无效或重复');
    approved.set(id, () => applyApprovedFileAction(descriptor));
  }
  return approved;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      'task-id': { type: 'string' }, 'schedule-id': { type: 'string' }, 'approved-actions': { type: 'string' },
    } });
    if (Boolean(values['task-id']) === Boolean(values['schedule-id'])) {
      throw new Error('指定一个 --task-id 或 --schedule-id');
    }
    if (values['schedule-id'] && values['approved-actions']) {
      throw new Error('固定的单次文件批准只能用于明确指定的 Brain 任务');
    }
    const runtime = {
      apiKey: process.env.OPENAI_API_KEY,
      baseUrl: process.env.BRAIN_API_URL,
      approvedActions: await loadApprovedActions(values['approved-actions']),
    };
    const receipt = values['task-id']
      ? await runFleetTask({ ...runtime, taskId: values['task-id'] })
      : await consumeFleetSchedule({ ...runtime, scheduleId: values['schedule-id'] });
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
  } catch (error) {
    process.stderr.write('四机巡检未完成：' + error.message + '\n');
    process.exitCode = 1;
  }
}
