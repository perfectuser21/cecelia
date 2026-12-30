import {execFile, execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {buildSync} from 'esbuild';
import {fixture, git, runtime} from './helpers/brain-deploy-preflight-fixture.mjs';

// 官方包的发布ESM含JSON裸import，Node22不能直接加载；只做CJS打包，不改schema/引擎。
const directory = mkdtempSync(join(tmpdir(), 'ci-official-concurrency-'));
after(() => rmSync(directory, {recursive: true, force: true}));
const bundle = buildSync({stdin: {
  contents: "export {parseWorkflow, NoOperationTraceWriter} from '@actions/workflow-parser'; export {Parser, Lexer, Evaluator, data} from '@actions/expressions';",
  resolveDir: fileURLToPath(new URL('../../../', import.meta.url)),
}, bundle: true, platform: 'node', format: 'cjs', write: false});
const entry = join(directory, 'official.cjs');
writeFileSync(entry, bundle.outputFiles[0].contents);
const {parseWorkflow, NoOperationTraceWriter, Parser, Lexer, Evaluator, data} = createRequire(import.meta.url)(entry);
const source = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const parsed = parseWorkflow({name: 'ci.yml', content: source}, new NoOperationTraceWriter());
const concurrency = parsed.value.find('concurrency');

function context(value) {
  if (value === null || value === undefined) return new data.Null();
  if (typeof value === 'string') return new data.StringData(value);
  if (typeof value === 'boolean') return new data.BooleanData(value);
  return new data.Dictionary(...Object.entries(value).map(([key, value]) => ({key, value: context(value)})));
}
function evaluate(token, github) {
  if (!token.isExpression) return token.value;
  // 官方workflow parser已将字符串插值编译为format表达式，完整交官方引擎执行。
  const ast = new Parser(new Lexer(token.expression).lex().tokens, ['github'], []).parse();
  const result = new Evaluator(ast, context({github})).evaluate();
  return typeof result.value === 'boolean' ? result.value : result.coerceString();
}
function policy(github, scope = concurrency) {
  return Object.fromEntries(['group', 'queue', 'cancel-in-progress'].map(key => {
    const token = scope.find(key);
    return [key, token ? evaluate(token, github) : (key === 'queue' ? 'single' : false)];
  }));
}
const pr = (login, ref, actor = login) => ({event_name: 'pull_request', ref, actor,
  event: {pull_request: {user: {login}}}});

test('官方workflow schema接受实际CI以及条件queue，只允许已知上下文', () => {
  const parsed = parseWorkflow({name: 'ci.yml', content: source}, new NoOperationTraceWriter());
  assert.deepEqual(parsed.context.errors.getErrors(), []);
  const invalid = source.replace(/queue:.*\n/, 'queue: ${{ secrets.PRIVATE }}\n');
  assert.notEqual(invalid, source, '必须测试实际queue字段，不能漏写后误绿');
  const rejected = parseWorkflow({name: 'bad.yml', content: invalid}, new NoOperationTraceWriter());
  assert.ok(rejected.context.errors.getErrors().length > 0, '官方schema必须拒绝queue非法context');
});

test('Dependabot不同PR共享同一组，保max队列且不取消运行；人工rerun也按PR作者识别', () => {
  const one = policy(pr('dependabot[bot]', 'refs/pull/1/merge'));
  const two = policy(pr('dependabot[bot]', 'refs/pull/2/merge', 'human-rerunner'));
  assert.deepEqual(one, {group: 'ci-dependabot', queue: 'max', 'cancel-in-progress': false});
  assert.deepEqual(two, one);
});

test('人类PR按ref分组，single且取消同PR旧提交，不被actor误判bot', () => {
  const one = policy(pr('human', 'refs/pull/3/merge', 'dependabot[bot]'));
  const two = policy(pr('human', 'refs/pull/4/merge'));
  assert.deepEqual(one, {group: 'ci-refs/pull/3/merge', queue: 'single', 'cancel-in-progress': true});
  assert.equal(two.group, 'ci-refs/pull/4/merge');
  assert.notEqual(one.group, two.group);
});

function mainRun(run_id, event_name = 'push') {
  return {event_name, ref:'refs/heads/main', actor:'dependabot[bot]', run_id, event:{}};
}

const release = parsed.value.find('jobs').find('brain-deploy').find('concurrency');
test('主线检查按运行隔离，发布与旧工作流共享 max 队列且不取消', () => {
  const legacy = {group:'ci-refs/heads/main', queue:'max', 'cancel-in-progress':false};
  for (const event of ['push', 'workflow_dispatch']) {
    const first = policy(mainRun('101', event));
    const second = policy(mainRun('102', event));
    assert.notEqual(first.group, second.group);
    for (const run of [first, second]) {
      assert.notEqual(run.group, legacy.group);
      assert.equal(run.queue, 'max');
      assert.equal(run['cancel-in-progress'], false);
    }
  }
  for (const id of ['101','102']) assert.deepEqual(policy(mainRun(id), release), legacy);
});

for (const event of ['push', 'workflow_dispatch']) test(event + '非main ref仍保single且不取消', () => {
  assert.deepEqual(policy({event_name: event, ref: 'refs/heads/release', event: {}}),
    {group: 'ci-refs/heads/release', queue: 'single', 'cancel-in-progress': false});
});

test('schedule保留weekly-codeql分组、single且不取消，不套用main max', () => {
  assert.deepEqual(policy({event_name: 'schedule', ref: 'refs/heads/main', event: {}}),
    {group: 'ci-weekly-codeql', queue: 'single', 'cancel-in-progress': false});
});

test('所有真实事件分支都不生成max+canceltrue非法组合', () => {
  for (const github of [pr('dependabot[bot]', 'refs/pull/1/merge'), pr('human', 'refs/pull/2/merge'),
    {event_name: 'push', ref: 'refs/heads/main', event: {}}, {event_name: 'workflow_dispatch', ref: 'refs/heads/main', event: {}}]) {
    const current = policy(github);
    assert.ok(!(current.queue === 'max' && current['cancel-in-progress'] === true));
  }
});

test('草稿转正式或改投 main 运行完整 CI，普通编辑不取消旧提交或覆盖其检查', () => {
  const trigger = parsed.value.find('on').find('pull_request');
  assert.deepEqual(trigger.find('branches').seq.map(t => t.value), ['main']);
  const events = trigger.find('types').seq.map(t => t.value);
  for (const action of ['opened','synchronize','reopened','ready_for_review','edited']) {
    assert.ok(events.includes(action), action);
  }
  const summary = parsed.value.find('jobs').find('ci-passed').find('name');
  const runName = parsed.value.find('run-name');
  for (const login of ['human', 'dependabot[bot]']) {
    const normal = pr(login, 'refs/pull/42/merge');
    function event(action, changes) {
      return {...normal, event: {...normal.event, action, changes}};
    }
    const update = event('synchronize');
    for (const current of [update, event('ready_for_review'), event('edited', {base:{ref:{from:'release'}}})]) {
      assert.deepEqual(policy(current), policy(update));
      assert.equal(evaluate(summary, current), '源码保底通过');
      assert.notEqual(evaluate(runName, current), 'CI metadata edit');
    }
    for (const field of ['title','body']) {
      const edit = event('edited', {[field]: {from:'old'}});
      assert.notEqual(policy(edit).group, policy(update).group);
      assert.equal(policy(edit)['cancel-in-progress'], false);
      assert.notEqual(evaluate(summary, edit), '源码保底通过');
      assert.equal(evaluate(runName, edit), 'CI metadata edit');
    }
  }
});

// job.if 是不带 ${{ }} 的原始表达式；always() 模拟 Actions 的状态函数。
function jobRuns(job, github, needs = {}) {
  const expression = parsed.value.find('jobs').find(job).find('if').value;
  const always = {name: 'always', minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(true)};
  const ast = new Parser(new Lexer(expression).lex().tokens, ['github', 'needs'], [always]).parse();
  return new Evaluator(ast, context({github, needs}), new Map([['always', always]])).evaluate().value;
}

test('Brain 发布只接受主线 push 且必需检查成功', () => {
  const push = mainRun('101');
  const runs = (event, result) => jobRuns('brain-deploy', event, {'ci-passed': {result}});
  assert.equal(runs(push, 'success'), true);
  for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
    assert.equal(runs(push, result), false, String(result));
  }
  for (const event of [mainRun('102', 'workflow_dispatch'), mainRun('103', 'schedule'),
    mainRun('104', 'pull_request'), {...push, ref:'refs/heads/release'}, {...push, ref:'refs/tags/main'}]) {
    assert.equal(runs(event, 'success'), false, event.event_name + ' ' + event.ref);
  }
});

for (const login of ['human', 'dependabot[bot]']) {
  for (const fields of [['title'], ['body'], ['title', 'body']]) test(`${login} 同次修改 base、${fields.join('、')} 运行全部必需检查`, () => {
    const base = pr(login, 'refs/pull/42/merge');
    const update = {...base, event: {...base.event, action: 'synchronize'}};
    const edit = {...base, event: {...base.event, action: 'edited', changes: {
      base: {ref: {from: 'release'}}, ...Object.fromEntries(fields.map(field => [field, {from: '旧内容'}])),
    }}};
    assert.deepEqual(policy(edit), policy(update));
    for (const job of ['security', 'checks', 'runtime-integration', 'codeql', 'ci-passed']) {
      assert.equal(jobRuns(job, edit), true, job);
    }
    assert.equal(evaluate(parsed.value.find('jobs').find('ci-passed').find('name'), edit), '源码保底通过');
    assert.notEqual(evaluate(parsed.value.find('run-name'), edit), 'CI metadata edit');
  });

  test(`${login} 同次修改 title、body 不取消正在运行的检查`, () => {
    const base = pr(login, 'refs/pull/42/merge');
    const update = {...base, event: {...base.event, action: 'synchronize'}};
    const edit = {...base, event: {...base.event, action: 'edited', changes: {
      title: {from: '旧标题'}, body: {from: '旧正文'},
    }}};
    assert.notEqual(policy(edit).group, policy(update).group);
    assert.equal(policy(edit)['cancel-in-progress'], false);
    for (const job of ['security', 'checks', 'runtime-integration', 'codeql', 'ci-passed']) {
      assert.equal(jobRuns(job, edit), false, job);
    }
    assert.notEqual(evaluate(parsed.value.find('jobs').find('ci-passed').find('name'), edit), '源码保底通过');
    assert.equal(evaluate(parsed.value.find('run-name'), edit), 'CI metadata edit');
  });
}

test('根 CI 直接声明 esbuild，避免依赖工作区的传递提升', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  assert.ok(manifest.devDependencies?.esbuild);
});

const execute = promisify(execFile);
const script = name => fileURLToPath(new URL('../' + name, import.meta.url));
const lock = group => join(directory, encodeURIComponent(group.toLowerCase()));

for (let pair = 1; pair <= 5; pair++) {
  test('慢发布与反序完成，双提交配对 ' + pair, async t => {
    const f = await fixture(t);
    const commits = [];
    for (const value of ['A', 'B']) {
      await f.put('packages/brain/server.js', pair + value);
      const sha = f.commit();
      const cwd = join(directory, pair + value);
      git(f.root, 'worktree', 'add', '-q', '--detach', cwd, sha);
      commits.push({sha, cwd, event:mainRun(pair + value)});
    }
    const [a, b] = commits;
    const check = ({event, cwd}, result = 'success') => {
      const needs = Object.fromEntries(['checks','security','runtime-integration','codeql']
        .map(id => [id, {result:id === 'checks' ? result : 'success'}]));
      return execFileSync('flock', ['-n', lock(policy(event).group), process.execPath, script('check-basic-results.mjs')],
        {cwd, env:{PATH:process.env.PATH, ...(process.env.TMPDIR ? {TMPDIR:process.env.TMPDIR} : {}), NEEDS_JSON:JSON.stringify(needs)}, stdio:'pipe'});
    };
    const deploy = ({event, cwd, sha}) => execute('flock', [
      lock(policy(event, release).group), 'bash', script('run-brain-deploy.sh'), f.url, sha, join(cwd, 'report.json'),
    ], {cwd, timeout:15000, env:{PATH:process.env.PATH, ...(process.env.TMPDIR ? {TMPDIR:process.env.TMPDIR} : {}), GITHUB_SHA:sha, REQUIRE_EXACT_SHA:'1',
      POLL_INTERVAL_S:'0', MAX_POLLS:'3', MAX_RETRIGGER:'0', DEPLOY_TOKEN:'fixture'}});
    for (const [first, second] of [[a,b],[b,a]]) {
      runtime(f, f.a);
      const writes = [];
      const started = Promise.withResolvers();
      const resume = Promise.withResolvers();
      let active = 0, peak = 0;
      f.post = async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const {sha} = JSON.parse(body);
        peak = Math.max(peak, ++active);
        writes.push(sha);
        started.resolve();
        await resume.promise;
        runtime(f, sha);
        active--;
        res.writeHead(202).end('{}');
      };
      check(first);
      const slow = deploy(first);
      let queued;
      try {
        await Promise.race([started.promise, slow.then(() => assert.fail('未进入切换'))]);
        assert.throws(() => execFileSync('flock', ['-n', lock('ci-refs/heads/main'), 'true']), {status:1});
        check(second);
        assert.equal(active, 1);
        queued = deploy(second);
      } finally { resume.resolve(); }
      await slow;
      if (second === a) await assert.rejects(queued, /DEPLOY_TARGET_REJECTED/);
      else await queued;
      assert.equal(peak, 1);
      assert.deepEqual(writes, first === a ? [a.sha,b.sha] : [b.sha]);
      assert.equal(f.state.git_sha, b.sha);
      await deploy(b);
      assert.equal(writes.length, first === a ? 2 : 1);
    }
    for (const result of ['failure','cancelled']) assert.throws(() => check(b, result), /checks 未完成/);
  });
}
