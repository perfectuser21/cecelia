import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, lstat, realpath, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';

const SHA256 = /^[a-f0-9]{64}$/;
const FILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

async function fileDigest(path) {
  const stat = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('目标须为单独的普通文件');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) {
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), bytes: stat.size };
}

async function privateRoot(path) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw new Error('处置目录须为已核验的绝对路径');
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) {
    throw new Error('处置目录须由执行账号独占写入');
  }
  return stat;
}

// The approved descriptor comes from local operator policy, never Agent arguments.
export async function applyApprovedFileAction({ kind, sourceRoot, archiveRoot, file, sha256 }) {
  if (!['cleanup', 'archive'].includes(kind) || !FILE_NAME.test(file ?? '') || !SHA256.test(sha256 ?? '')) {
    throw new Error('处置批准必须绑定单个文件及其摘要');
  }
  await privateRoot(sourceRoot);
  const source = join(sourceRoot, file);
  const current = await fileDigest(source);
  if (current && current.sha256 !== sha256) throw new Error('源文件摘要与批准不符');

  if (kind === 'cleanup') {
    if (!current) return { kind, status: 'already_absent', sha256, removedBytes: 0 };
    await unlink(source);
    return { kind, status: 'applied', sha256, removedBytes: current.bytes };
  }

  await privateRoot(archiveRoot);
  if (archiveRoot === sourceRoot) throw new Error('归档目录必须不同于源目录');
  const destination = join(archiveRoot, basename(file));
  const existing = await fileDigest(destination);
  if (existing && existing.sha256 !== sha256) throw new Error('目的地已有内容不同的文件');
  if (!current) {
    if (!existing) throw new Error('源文件和归档副本均不存在');
    return { kind, status: 'already_archived', sha256, removedBytes: 0 };
  }

  if (!existing) {
    const staging = join(archiveRoot, '.archive-' + randomUUID());
    try {
      await copyFile(source, staging, constants.COPYFILE_EXCL);
      if ((await fileDigest(staging))?.sha256 !== sha256) throw new Error('归档副本校验失败');
      await link(staging, destination);
    } finally {
      await unlink(staging).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  if ((await fileDigest(destination))?.sha256 !== sha256
      || (await fileDigest(source))?.sha256 !== sha256) throw new Error('归档读回或源文件复核失败');
  await unlink(source);
  return { kind, status: 'applied', sha256, removedBytes: current.bytes };
}
