import fs from 'node:fs';
import path from 'node:path';
import {normalizeRunReview} from '../../src/workflow-foundation/run-report.js';

export function readWorkspaceResult(workspace) {
  return readWorkspaceJson(workspace,'workflow-result.json',32 * 1024);
}
export function readWorkflowResult(runDir) {
  return readLocalJson(runDir,'workflow-result.json',32 * 1024);
}

// 复盘独立于业务回执。缺失、失配或无法读取时只保留客观记录。
export function readRunReview(runDir,job) {
  try {
    return normalizeRunReview(readLocalJson(runDir,'run-review.json',16 * 1024),job);
  } catch {
    return null;
  }
}

function readLocalJson(runDir,name,limit) {
  const workspace = path.join(fs.realpathSync(runDir), 'workflow-agent', 'workspace');
  return readWorkspaceJson(workspace,name,limit);
}

function readWorkspaceJson(workspace,name,limit) {
  if (fs.realpathSync(workspace) !== workspace) throw Error('workflow_result_workspace_invalid');
  const file = path.join(workspace, name);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit || (name === 'run-review.json' && stat.nlink !== 1)) throw Error('workflow_result_file_invalid');
    const bytes = Buffer.alloc(limit + 1);
    const size = fs.readSync(fd, bytes);
    if (size > limit || size !== stat.size) throw Error('workflow_result_file_invalid');
    return JSON.parse(bytes.subarray(0, size).toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}
