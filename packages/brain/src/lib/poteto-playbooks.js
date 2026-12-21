import { readFileSync } from 'node:fs';

const { current, previous } = JSON.parse(readFileSync(new URL('./pstack-releases.json', import.meta.url)));
export const currentRelease = current;

// 仅供已冻结的原任务恢复。新登记一律使用当前发行。
export function pinnedRelease(revision) {
  if (current.revision === revision) return current;
  return previous.find(item => item.revision === revision);
}

export function isPotetoPlaybook(name) {
  return name === 'figure-it-out' || (typeof name === 'string' && Object.hasOwn(current.playbooks, name));
}
