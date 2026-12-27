import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const branch = process.env.F1_SCOPE_BRANCH ?? '';
if (!branch.startsWith('cp-f1scope-')) process.exit(0);
const match = /^cp-f1scope-v1-(ci|worktree|ci_tests|worktree_tests)-[a-f0-9]{16}$/.exec(branch);
const base = process.env.F1_SCOPE_BASE ?? '', head = process.env.F1_SCOPE_HEAD ?? '';
if (!match || !/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head)
  || !process.env.F1_SCOPE_RULES_PATH) {
  console.error('Director F1 写域身份无效');
  process.exit(1);
}
try {
  const { f1DomainByName, f1WriteSetContains } = await import(pathToFileURL(process.env.F1_SCOPE_RULES_PATH).href);
  const scope = f1DomainByName(match[1]);
  const diff = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', `${base}...${head}`],
    { encoding:'utf8', maxBuffer:10 * 1024 * 1024 });
  const paths = diff.split('\0').filter(Boolean);
  if (!scope || !f1WriteSetContains(scope, paths)) throw Error('scope_violation');
  console.log('Director F1 候选变更属于冻结功能域');
} catch {
  console.error('Director F1 候选变更越过冻结功能域或无法验证');
  process.exitCode = 1;
}
