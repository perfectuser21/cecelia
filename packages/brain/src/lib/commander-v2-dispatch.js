/** 历史Commander仅保留冻结运行状态读取；正式派发统一交公共adapter。 */
import { execFile } from 'node:child_process';
import { SSH_BASE_ARGS } from './ssh-args.js';
import { sshRun } from './ssh-exec.js';
import { commanderRuntimeRoot, PRODUCTION_COMMANDER_ROOT, validateExecutionLocation } from './commander-runtime-location.js';
import { archiveCommand, archivedStatus } from './commander-v2-archive.js';
import { requireCommander } from './commander-v2-contract.js';

export async function statusCommander(e, deps = {}, location = e.execution_location) {
  const runtimeRoot = commanderRuntimeRoot(e);
  requireCommander(typeof e.run_id === 'string' && /^wfd-[a-f0-9-]+$/.test(e.run_id), 'run_id非法');
  validateExecutionLocation({envelope:e, execution_location:location});
  const host = location?.ssh_target;
  requireCommander(typeof host === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(host), '冻结执行宿主非法');
  requireCommander(location.run_directory === `~/wf-agent-runs/${e.run_id}`, '冻结运行目录非法');
  if (e.execution_location === undefined) {
    requireCommander(location.runtime_root === undefined || location.runtime_root === PRODUCTION_COMMANDER_ROOT, '历史运行根非法');
  }
  if (deps.status) return deps.status(e);
  const archived = runtimeRoot === PRODUCTION_COMMANDER_ROOT;
  const command = archived ? archiveCommand(e.run_id) : `${runtimeRoot}/wf-status.sh ${e.run_id}`;
  const probe = deps.sshProbe ?? (args => sshRun(execFile, args, {timeout:15000, encoding:'utf8', maxBuffer:16*1024*1024}));
  const result = JSON.parse(await probe([...SSH_BASE_ARGS, host, command]));
  return archived ? archivedStatus(e, result) : result;
}

export async function dispatchCommanderV2(pool, taskId, deps = {}) {
  const {createWorkflowCommonAdapter}=await import('./workflow-common-runner-adapter.js');
  return createWorkflowCommonAdapter(pool,deps.workflowCommon??{}).dispatch(taskId);
}
