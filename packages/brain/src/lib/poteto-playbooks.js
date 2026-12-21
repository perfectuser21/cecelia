import { readFileSync } from 'node:fs';

const { current, previous } = JSON.parse(readFileSync(new URL('./pstack-releases.json', import.meta.url)));
export const currentRelease = current;

export function pinnedRelease(revision) {
  if (current.revision === revision) return current;
  return previous.find(item => item.revision === revision);
}

export function isPotetoPlaybook(name) {
  return name === 'figure-it-out' || (typeof name === 'string' && Object.hasOwn(current.playbooks, name));
}
