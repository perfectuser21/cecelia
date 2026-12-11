import { randomUUID } from 'node:crypto';
import { claimAgentApiSkillTask, blockAgentApiSkillClaim } from './lib/task-lease.js';
import { runAgentApiSkill } from './lib/agent-api-skill-runner.js';
import { sweepAgentApiSkillDeliveries } from './lib/agent-api-skill-delivery.js';

export function createAgentApiSkillScheduler(options = {}) {
  const readConfig = options.readConfig ?? (() => ({
    enabled: process.env.AGENT_API_SKILLS_ENABLED === 'true',
    apiKey: process.env.OPENAI_AGENTS_API_KEY?.trim(),
    bundleRoot: process.env.AGENT_SKILL_BUNDLE_ROOT?.trim(),
  }));
  const claim = options.claim ?? claimAgentApiSkillTask;
  const run = options.run ?? runAgentApiSkill;
  const fail = options.fail ?? blockAgentApiSkillClaim;
  const sweep = options.sweep ?? sweepAgentApiSkillDeliveries;
  const claimer = `agent-api-skill:${randomUUID()}`;
  let active = false;
  let deliveryActive = false;
  return async pool => {
    if (!deliveryActive && typeof pool?.query === 'function') {
      deliveryActive = true;
      Promise.resolve().then(() => sweep(pool)).catch(error =>
        console.error('[agent-api-skill-scheduler] delivery recovery failed:', error.message))
        .finally(() => { deliveryActive = false; });
    }
    const config = readConfig();
    if (active || config?.enabled !== true || !config.apiKey?.trim() || !config.bundleRoot?.trim()) return;
    active = true;
    Promise.resolve().then(async () => {
      const task = await claim(pool, { claimer });
      if (!task) return;
      try {
        const result = await run({ taskId: task.id, tenantId: task.tenant_id,
          owner: { claimer: task.claimed_by, claimEpoch: task.claim_epoch } }, { pool });
        if (result?.state === 'uncertain') await fail(pool, task);
      } catch {
        await fail(pool, task);
      }
    }).catch(error => console.error('[agent-api-skill-scheduler] background failure:', error.message))
      .finally(() => { active = false; });
  };
}

export const runAgentApiSkillScheduler = createAgentApiSkillScheduler();
