import {maxBytes,origins,fail,utf8,git} from './publish-git-util.js';
export function readGitSkillFiles(repo,commit,name) {
  const remote = utf8(git(repo, ['config', '--local', '--no-includes', '--get-all', 'remote.origin.url'])).replace(/\n$/, '').split('\n');
  if (remote.length !== 1 || !origins.has(remote[0])) fail('origin 不是指定的团队仓库');
  const resolved = utf8(git(repo, ['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`])).trim();
  if (resolved !== commit) fail('必须指定已有的完整 commit');
  git(repo, ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/main']);
  git(repo, ['merge-base', '--is-ancestor', commit, 'refs/remotes/origin/main']);

  const listing = git(repo, ['ls-tree', '-r', '-t', '-z', '--full-tree', commit, '--', name]);
  const records = listing.toString('binary').split('\0').filter(Boolean);
  if (records.length > 301) fail('技能包含过多目录或文件');
  const files = [];
  let total = 0;
  let hasRoot = false;
  for (const record of records) {
    const tab = record.indexOf('\t');
    if (tab < 0) fail('Git 目录记录无效');
    const header = record.slice(0, tab).match(/^(\d{6}) (\w+) ([0-9a-f]{40})$/);
    const filename = utf8(Buffer.from(record.slice(tab + 1), 'binary'));
    if (!header || (filename !== name && !filename.startsWith(`${name}/`))) fail('Git 路径无效');
    if (filename === name) {
      if (header[1] !== '040000' || header[2] !== 'tree') fail('Skill 不是目录');
      hasRoot = true;
      continue;
    }
    const relative = filename.slice(name.length + 1);
    if (relative.length > 1024 || /[\\\x00-\x1f\x7f]/.test(relative)
        || relative.split('/').some(p => !p || p === '.' || p === '..')
        || relative.split('/').length > 16) fail('技能路径无效或过深');
    if (header[1] === '040000' && header[2] === 'tree') continue;
    if (!['100644', '100755'].includes(header[1]) || header[2] !== 'blob') fail('技能含符号链接、子模块或非常规文件');
    if (files.length >= 100) fail('技能文件过多');
    const size = Number(utf8(git(repo, ['cat-file', '-s', header[3]], 128)).trim());
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes - total) fail('技能内容超限');
    const data = git(repo, ['cat-file', 'blob', header[3]], maxBytes + 1);
    if (data.length !== size) fail('Git 对象大小不一致');
    files.push({ path: relative, content: utf8(data) });
    total += size;
  }
  if (!hasRoot) fail('指定 commit 中不存在 Skill 目录');
  return files;
}
