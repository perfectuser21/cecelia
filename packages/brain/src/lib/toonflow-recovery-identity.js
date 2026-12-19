import managedRepositories from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

const { TOONFLOW } = managedRepositories;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{40}$/;
const fields = 'base,head,next_base,next_head,pr,repo,run_id,task_id';

export function isToonflowRecoveryRequest(request) {
  return request && Object.keys(request).sort().join(',') === fields && request.repo === TOONFLOW.repo
    && typeof request.task_id === 'string' && UUID.test(request.task_id)
    && typeof request.run_id === 'string' && UUID.test(request.run_id)
    && Number.isSafeInteger(request.pr) && request.pr > 0
    && [request.base, request.head, request.next_base, request.next_head].every(value => typeof value === 'string' && SHA.test(value))
    && request.head !== request.base && request.base !== request.next_base && request.head !== request.next_base
    && request.head !== request.next_head && request.next_head !== request.next_base;
}
