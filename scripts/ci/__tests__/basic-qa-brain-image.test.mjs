import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const runner = 'verify-qa-brain-image.sh';
const source = new URL('../../../packages/brain/scripts/fleet-worker/' + runner, import.meta.url);
const image = 'sha256:' + '1'.repeat(64);
const report = value => ['success','failed'].map(status => ({ status, linked:value, body:value }));
const line = rows => 'QA_PROJECTION=' + JSON.stringify(rows);

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qa-brain-pair-')));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  copyFileSync(source, join(dir,runner));
  writeFileSync(join(dir,'qa-brain-projection-check.mjs'), '// 本地样例');
  const env = { ...process.env, PATH:dir+':'+process.env.PATH, LOG:join(dir,'docker.log') };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const git = (...args) => execFileSync('git',args,{cwd:dir,env,encoding:'utf8'}).trim();
  git('init','-q');
  const [base, candidate] = ['base','candidate'].map(label => {
    writeFileSync(join(dir,'revision'),label);
    git('add','revision');
    git('-c','user.name=fixture','-c','user.email=fixture@example.org','-c','commit.gpgsign=false',
      '-c','core.hooksPath=/dev/null','commit','-qm',label);
    return git('rev-parse','HEAD');
  });
  writeFileSync(join(dir,'docker'), `#!/bin/bash
set -eu
revision=$(tar -xOf - revision)
printf '%s\\n' "$*" >> "$LOG"
case "$revision" in
 base) printf '%s\\n' "$BASE_OUTPUT"; exit "$BASE_EXIT";;
 candidate) printf '%s\\n' "$CANDIDATE_OUTPUT"; exit "$CANDIDATE_EXIT";;
 *) exit 125;;
esac
`, { mode:0o755 });
  const run = (overrides={},args=[image,base,candidate]) => spawnSync('bash',[runner,...args],{
    cwd:dir,encoding:'utf8',env:{...env, BASE_OUTPUT:'log\n'+line(report(false)), CANDIDATE_OUTPUT:line(report(true)),
      BASE_EXIT:'0', CANDIDATE_EXIT:'0', ...overrides}
  });
  return { run, base, candidate, commands:() => readFileSync(env.LOG,'utf8').trim().split('\n') };
}

test('两份完整 Git 归档共用只读检查程序、镜像及隔离参数', t => {
  const { run, commands } = fixture(t);
  const result = run();
  assert.equal(result.status,0,result.stderr);
  const args = commands();
  assert.equal(args.length,2);
  assert.equal(args[0],args[1]);
  for(const flag of ['--network=none','--read-only','--user=65534:65534','--cap-drop=ALL',
    '--security-opt=no-new-privileges','--pull=never','--workdir=/workspace','--memory=512m',
    '--pids-limit=128','--cpus=1','--tmpfs=/workspace:',image,'qa-brain-projection-check.mjs:/check.mjs:ro',
    'tar -xf - -C /workspace','node /check.mjs']) assert.ok(args[0].includes(flag),flag);
});

test('环境错误、非唯一末行、错误结构及任一不符合预期的业务结果均失败', t => {
  const { run,base,candidate } = fixture(t);
  const yes = line(report(true));
  for (const overrides of [
    {BASE_EXIT:'1'}, {CANDIDATE_EXIT:'125'}, {BASE_OUTPUT:yes}, {CANDIDATE_OUTPUT:line(report(false))},
    ...['', 'QA_PROJECTION=broken',yes+'\n'+yes,yes+'\ntrailing',line({}),line(report(true).slice(1)),
      line(report(true).map(row=>({...row,status:'success'}))),
      line(report(true).map(row=>({...row,body:1}))),line(report(true).map(row=>({...row,extra:1}))),
      line(report(true).map(row=>({...row,linked:row.status!=='failed'})))].map(CANDIDATE_OUTPUT=>({CANDIDATE_OUTPUT}))
  ]) assert.notEqual(run(overrides).status,0,JSON.stringify(overrides));
  for(const args of [['latest',base,candidate],[image,base,base],[image,'main',candidate],[image,base,'a'.repeat(40)]])
    assert.notEqual(run({},args).status,0);
});

test('宿主 umask 077 时，由镜像非特权安装用户读取两级清单', () => {
  const script = readFileSync(new URL('build-qa-brain-image.sh', source), 'utf8');
  const [dependencies] = script.split('FROM ${BASE} AS dependencies\n')[1].split('RUN npm ci ');
  assert.match(dependencies, /^COPY --chown=cecelia:cecelia package\.json package-lock\.json \.\/$/m);
  assert.match(dependencies, /^COPY --chown=cecelia:cecelia packages\/ \.\/packages\/$/m);
  assert.doesNotMatch(dependencies, /^USER\s+(root|0)\b/m);
});
