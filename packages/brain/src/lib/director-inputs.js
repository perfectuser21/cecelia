import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const pattern = /^[a-f0-9]{40}$/;
const workspace = 'packages/mcp-readonly';
function readGit(root, ...args) {
  return execFileSync('git', args, { cwd: root, timeout: 10_000, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' }, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function runtimeInputs(ref, git) {
  const { packages } = JSON.parse(git('show', ref + ':package-lock.json'));
  const { overrides, workspaces } = JSON.parse(git('show', ref + ':package.json'));
  return { overrides, workspaces, inputs: directorDependencies(packages) };
}

export function directorDependencies(packages) {
  const inputs = new Map();
  function visit(key) {
    if (inputs.has(key)) return;
    const row = packages[key];
    if (!row || row.link) throw new Error('无法确认 Director 运行依赖');
    inputs.set(key, row);
    const mandatory = row.dependencies ?? {};
    for (const name of Object.keys({ ...mandatory, ...row.peerDependencies, ...row.optionalDependencies })) {
      let parent = key;
      while (true) {
        const dependency = (parent ? parent + '/' : '') + 'node_modules/' + name;
        if (packages[dependency]) {
          visit(dependency);
          break;
        }
        if (!parent) {
          if (mandatory[name] && !row.optionalDependencies?.[name]) throw new Error('缺失运行依赖 ' + name);
          break;
        }
        parent = parent.slice(0, Math.max(0, parent.lastIndexOf('/node_modules/')));
      }
    }
  }
  visit(workspace);
  return inputs;
}

export function directorChanged(before, sha, root) {
  const git = (...args) => readGit(root, ...args);
  if (!pattern.test(before) || !pattern.test(sha)) throw new Error('主线前驱无效');
  const files = git('diff', '--name-only', '--no-renames', before, sha, '--',
    workspace + '/director.js', workspace + '/package.json', workspace + '/src/director*.js',
    workspace + '/src/redact.js', 'scripts/deploy/director-host.sh');
  return !!files || !isDeepStrictEqual(runtimeInputs(before, git), runtimeInputs(sha, git));
}
