import { verifyDirectorDelivery } from './director-delivery.js';
import { shippingTerminalMatches } from './shipping-evidence.js';

function directorCompletionError(code) {
  return Object.assign(Error(code), { code });
}

export async function directorCompletion(task, pr, patch, verifyDirector = verifyDirectorDelivery) {
  if (!task.payload?.director_request && !pr.url.startsWith('https://github.com/perfectuser21/cecelia/pull/')) return null;
  const receipt = await verifyDirector(task, pr);
  if (!receipt && !task.payload?.director_request) return null;
  if (!receipt?.director_delivery) throw directorCompletionError('DIRECTOR_DELIVERY_MISSING');
  return { director_delivery: receipt.director_delivery, ...checkDirectorHandoff(task, pr, patch) };
}

export function checkDirectorHandoff(task, pr, patch) {
  const ship_terminal = patch?.ship_terminal ?? task.result?.ship_terminal;
  const handoff = patch?.handoff ?? task.result?.handoff;
  if (!shippingTerminalMatches(task.result, ship_terminal) || ship_terminal.merge_sha !== pr.mergeCommit?.oid
    || ship_terminal.head_sha !== pr.headRefOid || ship_terminal.task_id !== task.id || ship_terminal.pr_url !== pr.url) {
    throw directorCompletionError('DIRECTOR_TERMINAL_MISSING');
  }
  if (handoff?.schema_version !== 1 || handoff.task_id !== task.id || handoff.verdict !== 'PASS'
    || !Array.isArray(handoff.artifacts?.pr_urls) || !handoff.artifacts.pr_urls.includes(pr.url)) {
    throw directorCompletionError('DIRECTOR_HANDOFF_MISSING');
  }
  return { ship_terminal, handoff };
}
