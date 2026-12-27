import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const guard = resolve('scripts/ci/check-director-f1-scope.mjs');
const rules = resolve('packages/brain/src/workflow-foundation/director-f1-domains.js');

test('必需检查按真实 Git 差异拒绝越域新增及重命名', t => {
  const repo = mkdtempSync(join(tmpdir(), 'director-ci-scope-'));
  t.after(() => rmSync(repo, {recursive:true, force:true}));
  const env = {...process.env, GIT_AUTHOR_NAME:'Fixture', GIT_AUTHOR_EMAIL:'fixture@invalid',
    GIT_COMMITTER_NAME:'Fixture', GIT_COMMITTER_EMAIL:'fixture@invalid', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null'};
  const git = (...args) => execFileSync('git', ['-C',repo,...args], {encoding:'utf8',env}).trim();
  const commit = parent => { git('add','-A'); return git('commit-tree',git('write-tree'),...(parent ? ['-p',parent] : []),'-m','fixture'); };
  git('init','-b','main');
  const allowed = 'scripts/ci/__tests__/basic-concurrency.test.mjs', outside = 'scripts/dev/worktree/outside.sh';
  for (const file of [allowed, outside]) { mkdirSync(dirname(join(repo,file)),{recursive:true}); writeFileSync(join(repo,file),'before'); }
  const base = commit();
  writeFileSync(join(repo,allowed),'after');
  const allowedHead = commit(base);
  const run = (branch, head, currentBase = base) => spawnSync(process.execPath,[guard],{cwd:repo,encoding:'utf8',env:{...env,
    F1_SCOPE_BRANCH:branch,F1_SCOPE_BASE:currentBase,F1_SCOPE_HEAD:head,F1_SCOPE_RULES_PATH:rules}});
  const branch = 'cp-f1scope-v1-ci_tests-0123456789abcdef';
  assert.equal(run(branch,allowedHead).status,0);
  writeFileSync(join(repo,outside),'outside');
  const outsideHead = commit(base);
  assert.equal(run(branch,outsideHead).status,1);
  assert.equal(run(branch,allowedHead,outsideHead).status,1);
  git('reset','--hard',base);
  writeFileSync(join(repo,'scripts/dev/worktree/new.sh'),'new');
  const newHead = commit(base);
  assert.equal(run(branch,newHead).status,1);
  git('reset','--hard',base);
  git('mv',allowed,'scripts/dev/worktree/renamed.sh');
  const renameHead = commit(base);
  assert.equal(run(branch,renameHead).status,1);
  assert.equal(run('cp-f1scope-v1-unknown-0123456789abcdef',allowedHead).status,1);
  assert.equal(run('cp-ordinary',outsideHead).status,0);
  git('reset','--hard',base);
  const added = 'scripts/ci/__tests__/director-ci/new.test.mjs';
  mkdirSync(dirname(join(repo,added)),{recursive:true}); writeFileSync(join(repo,added),'test');
  assert.equal(run(branch,commit(base)).status,0);
  writeFileSync(join(repo,'scripts/ci/__tests__/director-ci/uncollected.js'),'test');
  assert.equal(run(branch,commit(base)).status,1);
});

test('必需工作流从基线读取规则，候选篡改守卫不能放行越域变更', t => {
  const repo = mkdtempSync(join(tmpdir(), 'director-ci-base-'));
  const runner = mkdtempSync(join(tmpdir(), 'director-ci-runner-'));
  t.after(() => { rmSync(repo,{recursive:true,force:true}); rmSync(runner,{recursive:true,force:true}); });
  const env = {...process.env, GIT_AUTHOR_NAME:'Fixture', GIT_AUTHOR_EMAIL:'fixture@invalid',
    GIT_COMMITTER_NAME:'Fixture', GIT_COMMITTER_EMAIL:'fixture@invalid', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null'};
  const git = (...args) => execFileSync('git',['-C',repo,...args],{encoding:'utf8',env}).trim();
  const commit = parent => { git('add','-A'); return git('commit-tree',git('write-tree'),...(parent ? ['-p',parent] : []),'-m','fixture'); };
  git('init','-b','main');
  const guardPath = 'scripts/ci/check-director-f1-scope.mjs';
  const rulesPath = 'packages/brain/src/workflow-foundation/director-f1-domains.js';
  const allowed = 'scripts/ci/__tests__/basic-concurrency.test.mjs', outside = 'scripts/dev/worktree/outside.sh';
  for (const file of [guardPath,rulesPath,allowed,outside]) mkdirSync(dirname(join(repo,file)),{recursive:true});
  writeFileSync(join(repo,guardPath),readFileSync(guard));
  writeFileSync(join(repo,rulesPath),readFileSync(rules));
  writeFileSync(join(repo,allowed),'before'); writeFileSync(join(repo,outside),'before');
  const base = commit();
  writeFileSync(join(repo,allowed),'after');
  const good = commit(base);
  writeFileSync(join(repo,guardPath),'process.exit(0);');
  writeFileSync(join(repo,outside),'outside');
  const bad = commit(base);
  git('update-ref','refs/heads/main',base);
  git('update-ref','refs/heads/cp-test',good);
  git('update-ref','refs/heads/bad',bad);
  const checkout = join(runner,'checkout');
  execFileSync('git',['clone','--depth=1','--branch','cp-test',`file://${repo}`,checkout],{env,stdio:'ignore'});
  const yaml = createRequire(import.meta.url)('js-yaml');
  const workflow = yaml.load(readFileSync(resolve('.github/workflows/ci.yml'),'utf8'));
  assert.equal(workflow.jobs['ci-passed'].steps[0].with['fetch-depth'], 1);
  const step = workflow.jobs['ci-passed'].steps.find(item => item.name === 'Validate Director frozen write scope');
  assert.ok(step && step.if === "github.event_name == 'pull_request'");
  const run = head => spawnSync('bash',['-e','-c',step.run],{cwd:checkout,encoding:'utf8',env:{...env,
    F1_SCOPE_BRANCH:'cp-f1scope-v1-ci_tests-0123456789abcdef',F1_SCOPE_BASE:base,F1_SCOPE_HEAD:head,RUNNER_TEMP:runner}});
  assert.equal(run(good).status,0);
  assert.equal(run(bad).status,1);
});
