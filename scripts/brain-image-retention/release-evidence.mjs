import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fail } from './policy.mjs';

export function releaseEvidence(root) {
  const dir = join(root, 'logs');
  function logs(created, recovered) {
    const parent = lstatSync(dir);
    if (!parent.isDirectory() || realpathSync(dir) !== dir || parent.uid !== 0 || (parent.mode & 0o022))
      throw fail('UNTRUSTED_DEPLOY_LOG');
    const result = [];
    for (const name of readdirSync(dir)) {
      const match = /^cecelia-deploy-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.log$/.exec(name);
      if (!match) continue;
      const start = Date.parse(match[1] + ':' + match[2] + ':' + match[3] + '.' + match[4] + 'Z');
      if (!(start <= recovered && start >= created - 3600000)) continue;
      const fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o022) || stat.size > 4194304
            || Math.abs(stat.birthtimeMs - start) > 2000 || stat.ctimeMs !== stat.mtimeMs)
          throw fail('UNTRUSTED_DEPLOY_LOG');
        const buffer = Buffer.alloc(stat.size + 1);
        if (result.length >= 32 || readSync(fd, buffer) !== stat.size || stat.ctimeMs !== fstatSync(fd).ctimeMs)
          throw fail('DEPLOY_LOG_CHANGED');
        result.push({ start, end: stat.mtimeMs, text: buffer.toString('utf8', 0, stat.size) });
      } finally { closeSync(fd); }
    }
    return result;
  }
  function source(sha, version) {
    const git = (args, stdout = 'pipe') => execFileSync('git', ['--no-replace-objects', '-C', root, ...args],
      { timeout: 30000, encoding: 'utf8', stdio: ['ignore', stdout, 'ignore'], env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1' } });
    git(['merge-base', '--is-ancestor', sha, 'HEAD']);
    const read = file => JSON.parse(git(['show', sha + ':' + file]));
    const pin = read('.skills-source.json');
    if (read('packages/brain/package.json').version !== version || pin.repository !== 'perfectuser21/zenithjoy-skills'
        || !/^[a-f0-9]{40}$/.test(pin.revision) || !/^[a-f0-9]{64}$/.test(pin.loader_sha256)) return false;
    for (const path of ['scripts/brain-build.sh', 'packages/brain/Dockerfile', 'packages/brain/package-lock.json'])
      git(['cat-file', '-e', sha + ':' + path]);
    git(['archive', '--format=tar', sha], 'ignore');
    return true;
  }
  return { logs, source };
}
