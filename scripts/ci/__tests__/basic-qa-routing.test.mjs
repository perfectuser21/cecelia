import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../qa-routing.mjs', import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'qa-routing-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const options = { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } };
  const git = (...args) => execFileSync('git', args, options).trim();
  git('init', '-q');
  git('config', 'user.name', 'QA');
  git('config', 'user.email', 'qa@example.invalid');
  git('config', 'core.filemode', 'true');
  function put(path, contents) {
    mkdirSync(join(cwd, dirname(path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  }
  function commit() {
    git('add', '-A');
    git('commit', '-qm', 'fixture', '--allow-empty');
    return git('rev-parse', 'HEAD');
  }
  put('docs/readme.md', '原文');
  const base = commit();
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], options);
  function check(route) {
    const head = commit();
    const result = run(base, head);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.base, report.head, report.route, report.shadow], [base, head, route, true]);
    assert.doesNotMatch(result.stdout, /pass|signature|independent_e2e/i);
  }
  return { cwd, put, git, commit, base, run, check };
}

test('只按提交分流，普通文档、混合代码、验收自身分别处理', t => {
  const { put, check } = fixture(t);
  put('docs/readme.md', '# 说明\n这是新文档。');
  put('docs/sub/a.txt', 'plain text');
  check('deterministic');
  put('app.js', 'throw Error("do not execute")');
  check('independent');
  put('packages/brain/src/lib/registered-qa-author.js', 'change');
  check('self-repair');
});

for (const file of ['.github/workflows/ci.yml', 'scripts/ci/__tests__/basic-qa-routing.test.mjs',
  'packages/brain/src/routes/coding-merge-gate.js', 'packages/brain/scripts/fleet-worker/poteto-qa-author.mjs']) {
  test('验收与工作流须独立回放 ' + file, t => {
    const { put, check } = fixture(t);
    put(file, 'changed');
    check('self-repair');
  });
}

for (const [label, change] of [
  ['删除', f => f.git('rm', '-q', 'docs/readme.md')],
  ['改名', f => f.git('mv', 'docs/readme.md', 'docs/new.md')],
  ['可执行位', f => chmodSync(join(f.cwd, 'docs/readme.md'), 0o755)],
  ['软链接', f => symlinkSync('readme.md', join(f.cwd, 'docs/link.md'))],
  ['隐藏目录', f => f.put('docs/.hidden/a.md', 'plain')],
  ['特殊路径', f => f.put('docs/a\nb.md', 'plain')],
  ['二进制', f => f.put('docs/file.txt', Buffer.from([65, 0, 66]))],
  ['无效 UTF-8', f => f.put('docs/file.txt', Buffer.from([255]))],
  ['脚本', f => f.put('docs/file.txt', '#!/bin/sh\necho test')],
  ['活动内容', f => f.put('docs/readme.md', '<script>alert(1)</script>')],
  ['链接', f => f.put('docs/readme.md', '[链接](https://example.invalid)')],
  ['代码围栏', f => f.put('docs/old.md', '~~~sh\necho test\n~~~')],
]) {
  test('排除低风险误判 ' + label, t => {
    const f = fixture(t);
    change(f);
    f.check('independent');
  });
}

test('无差异、逆向、缩写或缺失提交不能获得分级', t => {
  const { base, put, run, commit } = fixture(t);
  const empty = commit();
  put('docs/file.txt', 'new');
  const head = commit();
  for (const pair of [[base, empty], [head, base], [base.slice(0, 8), head], [base, 'f'.repeat(40)]]) {
    const result = run(...pair);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  }
});

test('CI 影子模式对落后分支记录保守结论，不能接受缺失对象', t => {
  const { base, put, run, commit } = fixture(t);
  put('docs/file.txt', 'new');
  const head = commit();
  const result = run('--ci-shadow', head, base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    shadow: true, base: head, head: base, route: 'independent', reason: 'base_not_ancestor',
  });
  assert.notEqual(run('--ci-shadow', base, 'f'.repeat(40)).status, 0);
});

test('PR scripts 组按事件双 SHA 报告影子分流，不改写签名', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const step = workflow.split('run: node scripts/ci/run-basic-check.mjs "$COMPONENT" "$SHARD"\n')[1].split('\n    if: github.event_name !=')[0];
  assert.match(step, /if: matrix.component == 'scripts' && github.event_name == 'pull_request'/);
  assert.ok(step.includes('BASE_REF: \'${{ github.event.pull_request.base.sha }}\''));
  assert.ok(step.includes('HEAD_REF: \'${{ github.event.pull_request.head.sha }}\''));
  assert.match(step, /run: node scripts\/ci\/run-basic-check\.mjs qa-shadow "\$BASE_REF" "\$HEAD_REF"\s*$/);
  assert.doesNotMatch(step, /continue-on-error|\|\| true|GITHUB_TOKEN/);
});

test('共享 CI 命令以同一对提交分流与回放，缺少完整回放输入时拒绝',t=>{
  const {cwd,put,commit,base}=fixture(t);
  put('scripts/ci/foo.mjs','export default 1');
  const head=commit();
  const runner=fileURLToPath(new URL('../run-basic-check.mjs',import.meta.url));
  const run=(...args)=>spawnSync(process.execPath,[runner,...args],{cwd,encoding:'utf8'});
  const result=run('qa-shadow',base,head);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{shadow:true,base,head,route:'self-repair',changedFiles:1});
  const missing=run('qa-shadow',base,head,'/tmp/no-case');
  assert.notEqual(missing.status,0);
  assert.equal(missing.stdout,'');
  const replay=['/tmp/public.cjs','c'.repeat(64),'sha256:'+'d'.repeat(64)];
  const steps=JSON.parse(run('--list','qa-shadow',base,head,...replay).stdout);
  assert.equal(steps.length,2);
  assert.deepEqual(steps[0].args.slice(-2),[base,head]);
  assert.deepEqual(steps[1].args.slice(1),[base,head,...replay]);
  assert.doesNotMatch(JSON.stringify(steps),/signature|independent_e2e|merge-gate/);
});
