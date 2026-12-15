import { readFileSync } from 'node:fs';
import { investigationRevision } from './coding-investigation-contract.js';

// 固定 /dev 读取器升级时从 cursor/plugins 的原目录生成，无需在 Brain 启动或任务登记时联网。
// { echo "$revision"; git --no-replace-objects ls-tree "$revision:pstack/skills/poteto-mode/playbooks"; } > poteto-playbooks.tree
const [revision, ...entries] = readFileSync(new URL('./poteto-playbooks.tree', import.meta.url), 'utf8').trimEnd().split('\n');
const plays = new Set(entries.map(entry => {
  const match = /^100644 blob [0-9a-f]{40}\t([a-z][a-z0-9-]{0,63})\.md$/.exec(entry);
  return match?.[1];
}));

export function isPotetoPlaybook(name) {
  // Poteto Mode 的无匹配剧本分支是独立技能 figure-it-out。
  return revision === investigationRevision && (name === 'figure-it-out' || plays.has(name));
}
