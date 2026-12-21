import { createRequire } from 'node:module';

const { current, previous } = createRequire(import.meta.url)('./pstack-releases.json');
export const currentRelease = current;

export function pinnedRelease(revision) {
  if (current.revision === revision) return current;
  return previous.find(item => item.revision === revision);
}

export function isPotetoPlaybook(name) {
  return name === 'figure-it-out' || (typeof name === 'string' && Object.hasOwn(current.playbooks, name));
}
