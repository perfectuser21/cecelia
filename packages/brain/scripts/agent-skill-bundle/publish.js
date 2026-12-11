#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { hashAgentSkillBundle, createAgentSkillBundleReader } from '../../src/lib/agent-skill-bundle.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const maxBytes = 2 * 1024 * 1024;
const origins = new Set([
  'https://github.com/perfectuser21/zenithjoy-skills',
  'https://github.com/perfectuser21/zenithjoy-skills.git',
  'git@github.com:perfectuser21/zenithjoy-skills',
  'git@github.com:perfectuser21/zenithjoy-skills.git',
  'ssh://git@github.com/perfectuser21/zenithjoy-skills',
  'ssh://git@github.com/perfectuser21/zenithjoy-skills.git',
]);
const fail = message => { throw new Error(message); };
const utf8 = bytes => {
  const value = decoder.decode(bytes);
  if (!Buffer.from(value).equals(bytes)) fail('Git 对象包含无效 UTF-8');
  return value;
};

function git(repo, args, limit = 4 * 1024 * 1024) {
  // No inherited Git configuration, transport, replacement objects, lazy fetch or external helpers.
  const env = { PATH: process.env.PATH, HOME: '/dev/null', LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '',
    GIT_OPTIONAL_LOCKS: '0' };
  try {
    return execFileSync('git', ['-C', repo, '-c', 'protocol.allow=never', ...args],
      { env, encoding: 'buffer', maxBuffer: limit, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    fail('本地 Git 校验或对象读取失败');
  }
}

async function directory(dir) {
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid()
      || (stat.mode & 0o022)) fail('目标目录必须由当前操作者拥有且不可被其他用户写入');
}

export async function publish({ repo, root, commit, name }) {
  if (![repo, root].every(p => typeof p === 'string' && path.isAbsolute(p) && path.resolve(p) === p))
    fail('仓库和目标根目录必须是规范绝对路径');
  if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name ?? '') || name.length > 64)
    fail('commit 或 Skill 名称格式无效');
  if (await fs.realpath(root) !== root || await fs.realpath(repo) !== repo) fail('路径不得包含符号链接');
  await directory(root);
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
  const bundle_sha256 = hashAgentSkillBundle(files);
  const metadata = { source_commit: commit, bundle_sha256 };
  const row = { name, status: 'active', metadata: { agent_api: metadata } };
  const commitRoot = path.join(root, commit);
  try { await fs.mkdir(commitRoot, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  await directory(commitRoot);
  const target = path.join(commitRoot, name);
  const check = () => createAgentSkillBundleReader(root)(row);
  try {
    await fs.lstat(target);
    await check();
    return metadata;
  } catch (error) {
    if (error.code !== 'ENOENT') fail('目标已存在但内容不匹配或不可安全读取');
  }
  const stage = await fs.mkdtemp(path.join(commitRoot, '.agent-skill-stage-'));
  try {
    for (const file of files) {
      const destination = path.join(stage, ...file.path.split('/'));
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const handle = await fs.open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(file.content, 'utf8'); } finally { await handle.close(); }
    }
    // The operator must exclude concurrent mutations of root and its ancestors.
    try { await fs.rename(stage, target); } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      await check();
      return metadata;
    }
    await check();
    return metadata;
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? await fs.realpath(process.argv[1]).catch(() => null) : null;
if (invokedPath && invokedPath === await fs.realpath(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (args.length !== 4) {
    console.error('用法：node publish.js <本地仓库绝对路径> <已有目标根目录绝对路径> <完整commit> <skill名称>');
    process.exitCode = 2;
  } else {
    try {
      const [repo, root, commit, name] = args;
      console.log(JSON.stringify({ agent_api: await publish({ repo, root, commit, name }) }));
    } catch (error) {
      console.error(`发布失败：${error.message}`);
      process.exitCode = 1;
    }
  }
}
