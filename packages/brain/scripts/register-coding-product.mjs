#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { applyRegisteredGrants } from './registered-coding/grants.mjs';
import { configDirectory, prepareRegisteredWorker, readOperatorFile } from './registered-coding/worker.mjs';

const help = `登记单个仓库的 M4 开发与独立 QA。

在 M4 预览，核对后由 root 应用。
  node scripts/register-coding-product.mjs worker --dry-run /安全目录/plan.json
  node scripts/register-coding-product.mjs worker --apply /安全目录/plan.json

将预览的 JSON 由可信运维渠道交给 Brain 发布机作 grants 预览。正式 grants 需要在 M4 应用后输出的新 receipt.json。
  node scripts/register-coding-product.mjs grants --dry-run /安全目录/plan.json /安全目录/receipt.json
  node scripts/register-coding-product.mjs grants --apply /安全目录/plan.json /安全目录/receipt.json

plan.json 以 repo 填写完整 owner/name，以 task_id、actor 填写进行中的原单和实际 claimed_by。
node_version_id 填写 us-mac-m4 当前执行节点版本，release_commit 填写已发布的 Cecelia Git SHA。
base_branch 填写 GitHub 默认分支，checkout 与 qa_checkout 填写两个独立 Git 仓库的绝对路径。
qa_image 填写独立验收镜像的 sha256 摘要。显式设置 github_credential 为 worker 使用现役身份，
或以 github_credential_file 指定 root 管理的单仓凭据文件。grants 从发布环境现有的 Brain DB 配置连接生产库。`;

async function main(args) {
  if (args.length===1 && ['-h','--help'].includes(args[0])) { console.log(help); return; }
  const [command,mode,planFile,receiptFile]=args;
  if (!['worker','grants'].includes(command) || !['--dry-run','--apply'].includes(mode)
    || args.length!==(command==='worker'?3:4) || !args.slice(2).every(file=>path.isAbsolute(file))) {
    throw Error('registered_coding_usage_invalid');
  }
  const apply=mode==='--apply';
  if (command==='worker' && apply && process.getuid()!==0) throw Error('registered_coding_operator_required');
  if (command==='worker' && !process.env.PSTACK_OPERATOR_LOCK_FD) {
    // flock is process-scoped and released by the OS on an interrupted operator.
    const acquire = `import fcntl, os, sys
fd=os.open(sys.argv[1],os.O_RDONLY | os.O_NOFOLLOW)
fcntl.flock(fd,fcntl.LOCK_EX)
os.set_inheritable(fd,True)
os.environ["PSTACK_OPERATOR_LOCK_FD"]=str(fd)
os.execv(sys.argv[2],sys.argv[2:])`;
    const child=spawnSync('/usr/bin/python3',['-c',acquire,configDirectory,process.execPath,fileURLToPath(import.meta.url),...args],{stdio:'inherit'});
    if (child.error || child.status!==0) process.exitCode=child.status || 1;
    return;
  }
  if (command==='worker') {
    const fd=Number(process.env.PSTACK_OPERATOR_LOCK_FD);
    const directory=fs.statSync(configDirectory), lock=fs.fstatSync(fd);
    if (!Number.isInteger(fd) || lock.dev!==directory.dev || lock.ino!==directory.ino) throw Error('registered_coding_operator_lock_invalid');
  }
  const plan=readOperatorFile(planFile,process.getuid());
  if(command==='worker') {
    console.log(JSON.stringify(prepareRegisteredWorker(plan,{apply})));
    return;
  }
  const receipt=readOperatorFile(receiptFile,process.getuid());
  const {readRegisteredBase}=await import('../src/execution-directory/registered-coding-repository.js');
  const upstream=await readRegisteredBase(plan.repo);
  if (upstream.base_ref!=='refs/heads/'+plan.base_branch) throw Error('registered_coding_default_branch_mismatch');
  const {DB_DEFAULTS}=await import('../src/db-config.js');
  const {default:pg}=await import('pg');
  const pool=new pg.Pool(DB_DEFAULTS);
  try {
    if ((await pool.query('SELECT current_database() AS name')).rows[0]?.name!=='cecelia') throw Error('registered_coding_database_mismatch');
    const result=await applyRegisteredGrants(pool,plan,receipt,{apply});
    console.log(JSON.stringify(result));
    if(result.requires_reconciliation)process.exitCode=1;
  } finally { await pool.end(); }
}

main(process.argv.slice(2)).catch(error=>{
  console.error(/^registered_coding_[a-z_]+$/.test(error.message)?error.message:'registered_coding_operation_unconfirmed');
  process.exitCode=1;
});
