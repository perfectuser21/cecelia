#!/usr/bin/env node
import {constants} from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {hashAgentSkillBundle,createAgentSkillBundleReader} from '../../src/lib/agent-skill-bundle.js';
import {fail} from './publish-git-util.js';
import {readGitSkillFiles} from './publish-git-source.js';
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
  const files = readGitSkillFiles(repo,commit,name);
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
