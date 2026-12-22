import { execFile, spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify, TextDecoder } from 'node:util';

const git = '/usr/bin/git';
const docker = process.platform === 'darwin' ? '/opt/homebrew/bin/docker' : '/usr/bin/docker';
const limits = { timeout: 30000, maxBuffer: 65536, killSignal: 'SIGKILL' };
const gitEnv = { PATH: '/usr/bin:/bin', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'file' };
const command = promisify(execFile);

function validate({ repoDir, image, revision, operation }) {
  const { entry, args, stdin, evaluate } = operation ?? {};
  if (typeof repoDir !== 'string' || !isAbsolute(repoDir)
    || typeof image !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(image)
    || typeof revision !== 'string' || !/^[0-9a-f]{40}$/.test(revision)
    || typeof entry !== 'string' || entry.length > 512 || !/^[a-zA-Z0-9_./-]+\.[cm]?js$/.test(entry)
    || entry.split('/').some(part => !part || part === '..' || part === '.')
    || (evaluate !== undefined && (typeof evaluate !== 'string' || !evaluate.trim()
      || evaluate.includes('\0') || Buffer.byteLength(evaluate) > 32768))
    || !Array.isArray(args) || args.length > 64 || [...args].some(arg => typeof arg !== 'string' || arg.includes('\0'))
    || Buffer.byteLength(JSON.stringify(args)) > 16384 || typeof stdin !== 'string' || Buffer.byteLength(stdin) > 65536) {
    throw Error('direct_cli_invalid_request');
  }
}

async function runArchive(writeArchive, id) {
  let child;
  const result = new Promise((resolve, reject) => {
    child = execFile(docker, ['start', '--attach', '--interactive', id],
      { ...limits, encoding: 'buffer' }, (error, stdout, stderr) => {
        if (error && !Number.isInteger(error.code)) return reject(error);
        resolve({ code: error?.code ?? 0, stdout, stderr });
      });
  });
  try {
    const [run] = await Promise.all([result, writeArchive(child.stdin)]);
    const state = JSON.parse((await command(docker, ['inspect', '--format={{json .State}}', id], limits)).stdout);
    if (state.Status !== 'exited' || state.Error || state.OOMKilled || state.ExitCode !== run.code
      || run.code < 0 || run.code >= 125) throw Error('direct_cli_exit_unconfirmed');
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return { code: run.code, stdout: decoder.decode(run.stdout), stderr: decoder.decode(run.stderr) };
  } finally {
    child.kill('SIGKILL');
  }
}

async function streamCommit(repoDir, revision, target) {
  const archive = spawn(git, ['-C', repoDir, 'archive', '--format=tar', revision],
    { ...limits, env: gitEnv, stdio: ['ignore', 'pipe', 'ignore'] });
  const completed = new Promise((resolve, reject) => {
    archive.once('error', reject);
    archive.once('close', code => code === 0 ? resolve() : reject(Error('direct_cli_archive_failed')));
  });
  try {
    await Promise.all([completed, pipeline(archive.stdout, target)]);
  } finally {
    archive.kill('SIGKILL');
  }
}

// 只准备受检提交和容器入口，不运行宿主程序。运行时固定使用下方的隔离容器。
export async function prepareDirectCli(input, nodeBin = '/usr/local/bin/node') {
  const request = structuredClone(input);
  validate(request);
  const { repoDir, image, revision, operation: { entry, args, stdin, evaluate } } = request;
  const read = async (...argv) => (await command(git, ['-C', repoDir, ...argv], { ...limits, env: gitEnv })).stdout;
  if ((await read('cat-file', '-t', revision)).trim() !== 'commit'
    || !/^100(?:644|755) blob /.test(await read('ls-tree', revision, '--', entry))) {
    throw Error('direct_cli_entry_unavailable');
  }
  const modulePath = './' + entry;
  const runtimeArgs = evaluate === undefined ? ['--', modulePath] : [
    '--input-type=module', '--eval', `const target = await import(${JSON.stringify(modulePath)});\n${evaluate}`,
    '--', '[eval]',
  ];
  const argv = ['-ceu',
    'file=$(mktemp) || exit 125; exec 3<"$file"; printf %s "$1" | base64 -d > "$file" || exit 125; '
      + 'rm -f "$file"; shift; tar -xf - || exit 125; test -f "$2" && test ! -L "$2" || exit 125; '
      + 'if test -d /opt/qa/packages/brain/node_modules && test -d packages/brain; then '
      + 'test ! -L packages && test ! -L packages/brain && test ! -L node_modules && test ! -e node_modules '
      + '&& ln -sT /opt/qa/packages/brain/node_modules packages/brain/node_modules || exit 125; fi; '
      + 'runtime=$1; shift 2; exec "$runtime" "$@" <&3 3<&-',
    'direct-cli', Buffer.from(stdin).toString('base64'), nodeBin, modulePath, ...runtimeArgs, ...args];
  return { image, argv, writeArchive: target => streamCommit(repoDir, revision, target) };
}

export async function runDirectCli(input) {
  const { image, argv, writeArchive } = await prepareDirectCli(input);
  const { stdout } = await command(docker, ['create', '--interactive', '--pull=never', '--network=none',
    '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534',
    '--memory=512m', '--memory-swap=512m', '--cpus=1', '--pids-limit=64', '--log-driver=none',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m',
    '--tmpfs=/workspace:rw,noexec,nosuid,nodev,size=256m,uid=65534,gid=65534,mode=0700',
    '--workdir=/workspace', '--env=HOME=/tmp', '--entrypoint=/bin/sh', image, ...argv], limits)
    .catch(() => { throw Error('direct_cli_create_failed'); });
  const id = stdout.trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('direct_cli_create_failed');
  try {
    return await runArchive(writeArchive, id);
  } finally {
    await command(docker, ['rm', '--force', '--volumes', id], limits);
  }
}
