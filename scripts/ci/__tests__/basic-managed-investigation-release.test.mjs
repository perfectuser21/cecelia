import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const api = async () => (await import('../../../packages/brain/scripts/fleet-worker/managed-investigation-release.cjs')).default;
const installer = async () => import('../../../packages/brain/scripts/deploy-managed-investigation.mjs');
test('正式发行按本地受保护政策校验单一研究身份，普通账号和其他版本隔离', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'closed-research-')));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const {stageManagedInvestigation} = await installer();
  const {createManagedReleaseReader} = await api();
  const source = path.resolve(import.meta.dirname,'../../../packages/brain');
  const nodeActor = process.getuid();
  const opts={releaseRoot:path.join(dir,'releases'),serviceRoot:path.join(dir,'service'),owner:nodeActor,protectedRoot:dir,
    policyFile:path.join(dir,'policy.json'),runnerFile:path.join(dir,'runner.json')};
  await fs.mkdir(opts.serviceRoot,{mode:0o700});
  const authHome=path.join(dir,'team6');
  await fs.mkdir(authHome,{mode:0o700}); // 安装阶段不需要任何登录。身份校验属于真正启动环节。
  const command=path.join(dir,'codex');
  await fs.writeFile(command,'signed-test-tool',{mode:0o555});
  const revision='1'.repeat(40);
  const worktrees=path.join(dir,'worktrees');await fs.mkdir(worktrees,{mode:0o700});
  const fleet={release_commit:revision,accounts:{team6:{mode:'subscription',home:authHome}},
    worktree_root:worktrees,registered_products:{'actual/repo':{}}};
  const policy={protocol:'managed-coding-investigation-policy/v1',auth_identity_sha256:'a'.repeat(64),command,
    command_sha256:hash('signed-test-tool'),codex_config_sha256:hash(''),codex_config_present:false};
  await fs.writeFile(opts.runnerFile,JSON.stringify(fleet),{mode:0o644});
  await fs.writeFile(opts.policyFile,JSON.stringify(policy),{mode:0o644});
  const sourceFile = async (ref,name) => {
    assert.equal(ref,revision);
    return fs.readFile(path.join(source,name));
  };
  const release=await stageManagedInvestigation(opts,sourceFile);
  const reader=createManagedReleaseReader(opts);
  const original=await reader.prepareManagedInvestigationRelease(release.bundle_sha256);
  assert.equal(original.cli_path,release.cli_path);
  assert.equal(original.config_path,release.config_path);
  const config=JSON.parse(await fs.readFile(release.config_path));
  assert.equal(config.profiles.length,1);
  assert.equal(config.profiles[0].department,'coding-investigation');
  assert.equal(config.profiles[0].auth_mode,'subscription');
  assert.deepEqual(config.profiles[0].managed_product_worktrees,{root:worktrees,registered:['actual/repo']});
  assert.equal(config.profiles[0].codex_home,authHome);
  assert.equal(config.profiles[0].auth_identity_sha256,policy.auth_identity_sha256);
  assert.equal(config.profiles[0].command_sha256,policy.command_sha256);
  await assert.rejects(reader.prepareManagedInvestigationRelease('b'.repeat(64)));
  await assert.rejects(reader.openManagedInvestigationRelease('../'+release.bundle_sha256));
  await assert.rejects(stageManagedInvestigation(opts,async (ref,name) => name.endsWith('/worker.mjs') ? Buffer.from('tampered'):sourceFile(ref,name)),/source/);
  await fs.writeFile(opts.runnerFile,JSON.stringify({...fleet,release_commit:'2'.repeat(40)}));
  await assert.rejects(reader.prepareManagedInvestigationRelease(release.bundle_sha256));
  assert.equal((await reader.openManagedInvestigationRelease(release.bundle_sha256)).config_path,original.config_path);
  const checkout=path.join(dir,'repo');await fs.mkdir(checkout);
  const git=(...args)=>execFileSync('git',['-c','user.email=local@example.invalid','-c','user.name=Fixture','-c','commit.gpgSign=false','-C',checkout,...args],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}});
  git('init','-q','--initial-branch=cp-12101700-investigation-fixture');
  const cert=JSON.parse(await fs.readFile(path.join(path.dirname(original.config_path),'release-certificate.json')));
  for(const [name] of cert.files) {
    const dest=path.join(checkout,'packages/brain',name);
    await fs.mkdir(path.dirname(dest),{recursive:true});await fs.copyFile(path.join(source,name),dest);
  }
  git('add','.');git('commit','-qm','unrelated release');
  const revise=async()=>fs.writeFile(opts.runnerFile,JSON.stringify({...fleet,release_repo:checkout,release_commit:git('rev-parse','HEAD').trim()}));
  await revise();
  assert.equal((await reader.prepareManagedInvestigationRelease(release.bundle_sha256)).config_path,original.config_path);
  await fs.appendFile(path.join(checkout,'packages/brain/scripts/native-agent/worker.mjs'),'\n// changed successor');
  git('commit','-qam','changed worker');await revise();
  await assert.rejects(reader.prepareManagedInvestigationRelease(release.bundle_sha256));
  assert.deepEqual(await reader.openManagedInvestigationRelease(release.bundle_sha256),original);
  assert.deepEqual(await reader.managedInvestigationMaintenance(),{pending:0});
  await fs.mkdir(path.join(opts.serviceRoot,'sessions','bad'));
  await assert.rejects(reader.managedInvestigationMaintenance());
  await fs.chmod(release.cli_path,0o644);
  await fs.writeFile(release.cli_path,Buffer.from('modified'));
  await assert.rejects(reader.openManagedInvestigationRelease(release.bundle_sha256));
});
