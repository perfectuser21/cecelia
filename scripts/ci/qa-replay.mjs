import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
  encoding:'utf8', timeout:15000, stdio:['ignore','pipe','ignore'],
}).trim();

// 仅运行独立提供的公开回归夹具。第一行是夹具，余下是 Git 快照，两者不进入命令行和环境。
const bootstrap = [
  'umask 077',
  'IFS= read -r source || exit 125',
  'printf %s "$source" | base64 -d >/tmp/fixture.cjs || exit 125',
  'tar -xf - -C /workspace || exit 125',
  'exec node --no-global-search-paths --input-type=commonjs </tmp/fixture.cjs',
].join('; ');

function replay(revision, source, image) {
  const dir = mkdtempSync(join(tmpdir(), 'qa-replay-'));
  const input = join(dir, 'input');
  const name = 'qa-shadow-' + randomUUID();
  try {
    writeFileSync(input, source.toString('base64') + '\n', {mode:0o600});
    const output = openSync(input, 'a');
    try {
      execFileSync('git', ['--no-replace-objects', 'archive', '--format=tar', revision], {
        stdio:['ignore',output,'ignore'], timeout:60000, killSignal:'SIGKILL',
      });
    } finally { closeSync(output); }
    const fd = openSync(input, 'r');
    try {
      const result = spawnSync('docker', [
        'run','--rm','--name',name,'-i','--pull=never','--network=none','--read-only','--cap-drop=ALL',
        '--security-opt=no-new-privileges','--user=65534:65534','--memory=512m','--memory-swap=512m',
        '--pids-limit=128','--cpus=1','--tmpfs=/tmp:rw,noexec,nosuid,size=16m',
        '--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700',
        '--workdir=/workspace','--env=HOME=/tmp','--env=LANG=C.UTF-8','--entrypoint=/bin/sh',image,'-ceu',bootstrap,
      ], {stdio:[fd,'ignore','ignore'],timeout:90000,killSignal:'SIGKILL'});
      if (result.error || result.signal) {
        spawnSync('docker', ['kill',name], {stdio:'ignore', timeout:10000,killSignal:'SIGKILL'});
        throw Error('隔离回放中断');
      }
      return result.status;
    } finally { closeSync(fd); }
  } finally { rmSync(dir, {recursive:true,force:true}); }
}

// 公开夹具约定：通过退出 0，仅明确断言不符退出 42。普通异常、缺依赖等均不可作为复现证据。
const assertionFailed = 42;

function observe(args) {
  const [base, head, file, fixture_sha256, image] = args;
  if (args.length !== 5 || base === head || ![base,head].every(id => /^[a-f0-9]{40}$/.test(id))
      || !/^sha256:[a-f0-9]{64}$/.test(image)) throw Error('版本或镜像无效');
  const root = realpathSync(git('rev-parse', '--show-toplevel'));
  const fixture = realpathSync(file);
  const stat = statSync(fixture);
  if (fixture.startsWith(root + sep) || !stat.isFile() || !stat.size || stat.size > 65536)
    throw Error('需要独立夹具');
  const source = readFileSync(fixture);
  if (createHash('sha256').update(source).digest('hex') !== fixture_sha256) throw Error('摘要不符');
  for (const revision of [base,head]) {
    if (git('cat-file','-t',revision) !== 'commit') throw Error('提交无效');
  }
  git('merge-base','--is-ancestor',base,head);
  const base_exit = replay(base, source, image);
  const head_exit = replay(head, source, image);
  const outcome = ![base_exit,head_exit].every(code => code === 0 || code === assertionFailed) ? 'environment_error'
    : base_exit === 0 ? 'baseline_not_reproduced'
    : head_exit === assertionFailed ? 'both_failed' : 'reproduced_change';
  return {shadow:true, base, head, image, fixture_sha256, base_exit, head_exit, outcome};
}

let report;
try { report = observe(process.argv.slice(2)); }
catch { report = {shadow:true, outcome:'environment_error'}; }
process.stdout.write(JSON.stringify(report) + '\n');
process.exitCode = report.outcome === 'reproduced_change' ? 0 : 1;
