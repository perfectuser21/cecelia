import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCodexWorkflowParent } from '../../../packages/brain/scripts/commander-workflow/codex-workflow-parent.mjs';
import { selectWorkflowAgents } from '../../../packages/brain/scripts/commander-workflow/workflow-agent-bindings.mjs';
import { readWorkflowResult } from '../../../packages/brain/scripts/commander-workflow/workflow-result.mjs';
import { verifyWorkflowDelivery } from './verify.mjs';

if (process.argv.length < 3 || process.argv.length > 4) throw Error('用法：node tests/fixtures/foundation-hash-challenge/run.mjs <Worker 配置文件> [已验证的消费仓路径]');
const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const sourceDir = await realpath(process.argv[3] || fileURLToPath(new URL('../../../', import.meta.url)));
const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-workflow-')));
const runDir = join(root, 'run');
await mkdir(runDir, { mode: 0o700 });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function freeze(path) {
  return { path, sha256: hash(await readFile(join(sourceDir, path))) };
}

const taskId = randomUUID();
const runId = randomUUID();
const input = { challenge: randomBytes(16).toString('hex') };
const activityKeys = ['digest'];
const agentSelection = selectWorkflowAgents(config.codex_auth.home, 'foundation_hash_challenge', activityKeys);
const receipt = await runCodexWorkflowParent({
  codex: { command: config.codex_command, command_sha256: hash(await readFile(config.codex_command)) },
  codexAuth: config.codex_auth,
  sourceDir, runDir, taskId, runId, input, activityKeys, agentSelection,
  workflowSkill: await freeze('.claude/skills/foundation-hash-challenge/SKILL.md'),
  supportFiles: [await freeze('.claude/skills/foundation-hash-challenge-digest/SKILL.md')],
  deadlineMs: Date.now() + 300000,
});
assert.equal(receipt.exit_code, 0, '无头 Codex 执行失败；运行目录 ' + runDir);
const result = readWorkflowResult(runDir);
const checked = await verifyWorkflowDelivery({ run: { task_id: taskId, run_id: runId, input }, runDir, result });
assert.equal(checked.verified, true, '独立验收失败；运行目录 ' + runDir);
process.stdout.write(JSON.stringify({
  task_id: taskId, run_id: runId, runDir, challenge: input.challenge, evidence: checked.evidence,
  agent_selection: agentSelection && {
    agent: agentSelection.agent,
    activities: agentSelection.activities,
    catalog_sha256: agentSelection.catalog_sha256,
  },
}) + '\n');
