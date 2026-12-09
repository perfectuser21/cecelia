import fs from 'node:fs';
import path from 'node:path';

// The Workflow writes this data file as its final action. The host only transports it.
export function readWorkflowResult(runDir) {
  const workspace = path.join(fs.realpathSync(runDir), 'workflow-agent', 'workspace');
  if (fs.realpathSync(workspace) !== workspace) throw Error('workflow_result_workspace_invalid');
  const file = path.join(workspace, 'workflow-result.json');
  const limit = 32 * 1024;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error('workflow_result_file_invalid');
    const bytes = Buffer.alloc(limit + 1);
    const size = fs.readSync(fd, bytes);
    if (size > limit) throw Error('workflow_result_file_invalid');
    return JSON.parse(bytes.subarray(0, size).toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

export function validWorkflowResult(receipt, {task_id, run_id}) {
  const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
  return Object.keys(receipt ?? {}).sort().join(',') === 'evidence,run_id,status,summary,task_id'
    && receipt.task_id === task_id && receipt.run_id === run_id
    && ['completed', 'failed', 'needs_review'].includes(receipt.status)
    && text(receipt.summary, 2000)
    && Array.isArray(receipt.evidence) && receipt.evidence.length <= 24
    && (receipt.status !== 'completed' || receipt.evidence.length > 0)
    && receipt.evidence.every(item => item && Object.keys(item).join(',') === 'ref' && text(item.ref, 500));
}
