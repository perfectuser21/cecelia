import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const api = async () => (await import('../../../packages/brain/scripts/fleet-worker/managed-investigation-release.cjs')).default;
const installer = async () => import('../../../packages/brain/scripts/deploy-managed-investigation.mjs');
test('正式发行按本地受保护政策校验单一研究身份，普通账号和其他版本隔离', async t => {
  const fixtureRoot=process.getuid()===0?os.homedir():os.tmpdir();
  const dir=await fs.realpath(await fs.mkdtemp(path.join(fixtureRoot,'closed-research-')));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const {stageManagedInvestigation} = await installer();
  const {createManagedReleaseReader} = await api();
  const source = path.resolve(import.meta.dirname,'../../../packages/brain');
  const nodeActor = process.getuid();
  const authority=path.join(dir,'authority'); await fs.mkdir(authority);
  const opts={releaseRoot:path.join(dir,'releases'),serviceRoot:path.join(dir,'service'),owner:nodeActor,protectedRoot:dir,
    policyFile:path.join(authority,'managed-investigation-policy.json'),runnerFile:path.join(authority,'runner.json')};
  await fs.mkdir(opts.serviceRoot,{mode:0o700});
  const authHome=path.join(dir,'team6');
  await fs.mkdir(authHome,{mode:0o700}); // 安装阶段不需要任何登录。身份校验属于真正启动环节。
  const command=path.join(dir,'codex');
  await fs.writeFile(command,'signed-test-tool',{mode:0o555});
  const revision='1'.repeat(40);
  const worktrees=path.join(dir,'worktrees');await fs.mkdir(worktrees,{mode:0o700});
  const fleet={release_commit:revision,accounts:{team6:{mode:'subscription',home:authHome}},
    worktree_root:worktrees,repositories:{},registered_products:{'actual/repo':{}}};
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
  for(const name of [...cert.files.map(pair=>pair[0]),'scripts/deploy-managed-investigation.mjs','scripts/native-agent-release.mjs']) {
    const dest=path.join(checkout,'packages/brain',name);
    await fs.mkdir(path.dirname(dest),{recursive:true});await fs.copyFile(path.join(source,name),dest);
  }
  git('add','.');git('commit','-qm','unrelated release');
  const revise=async()=>fs.writeFile(opts.runnerFile,JSON.stringify({...fleet,release_repo:checkout,release_commit:git('rev-parse','HEAD').trim()}));
  await revise();
  assert.equal((await reader.prepareManagedInvestigationRelease(release.bundle_sha256)).config_path,original.config_path);
  // 同一真实 Git 发行在登记新产品前后签发两份配置，旧运行保留原配置。
  const {prepareRegisteredWorker}=await import('../../../packages/brain/scripts/registered-coding/worker.mjs');
  const {countManagedTrustAppend}=await import('../../../packages/brain/scripts/native-agent/investigation.mjs');
  const {loadRun,digest:objectDigest}=await import('../../../packages/brain/scripts/native-agent/store.mjs');
  const runId=randomUUID(),stateDir=config.state_dir,oldRun=path.join(stateDir,runId);
  const frozen={source_digest:release.bundle_sha256,config_digest:objectDigest(config)};
  const request={input:{run_id:runId,access:'coding-investigation-read-only/v1'},frozen};
  await fs.mkdir(oldRun,{mode:0o700});
  await fs.writeFile(path.join(oldRun,'request.json'),JSON.stringify(request),{mode:0o600});
  await fs.writeFile(path.join(oldRun,'state.json'),JSON.stringify({request_digest:objectDigest(request),status:'running'}),{mode:0o600});
  const repo='actual/new-product',task=randomUUID();
  const plan={repo,task_id:task,actor:'owner',node_version_id:randomUUID(),release_commit:git('rev-parse','HEAD').trim(),
    base_branch:'main',checkout:path.join(dir,'product'),qa_checkout:path.join(dir,'qa'),qa_image:'sha256:'+'a'.repeat(64),github_credential:'worker'};
  for(const location of [plan.checkout,plan.qa_checkout]){
    await fs.mkdir(location); execFileSync('git',['-C',location,'init','-q','-b','main']);
    execFileSync('git',['-C',location,'remote','add','origin','https://github.com/'+repo+'.git']);
  }
  const workerOptions={files:{runner:opts.runnerFile,qa:path.join(authority,'qa.json')},ownerUid:nodeActor,verifyRelease:()=>{}};
  const combined=path.join(dir,'pstack-combined-rollout');
  const actualAuthority=path.join(combined,plan.release_commit,'authority');
  await fs.mkdir(actualAuthority,{recursive:true});
  await fs.cp(path.join(checkout,'packages'),path.join(actualAuthority,'packages'),{recursive:true});
  const activate=file=>JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',
    'const {stageManagedInvestigation}=await import(process.argv[2]);console.log(JSON.stringify(await stageManagedInvestigation(JSON.parse(process.argv[3]))));',
    'fixture',file,JSON.stringify(opts)],{encoding:'utf8'}));
  workerOptions.research={authority:combined,releases:opts.releaseRoot,owner:nodeActor,protectedRoot:dir,activate};
  const approved=await fs.readFile(path.join(actualAuthority,'packages/brain/scripts/deploy-managed-investigation.mjs'));
  await fs.appendFile(path.join(actualAuthority,'packages/brain/scripts/deploy-managed-investigation.mjs'),'// not the pinned installer');
  assert.throws(()=>prepareRegisteredWorker(plan,{...workerOptions,apply:true}),/authority_invalid/);
  await assert.rejects(reader.prepareManagedInvestigationRelease(release.bundle_sha256));
  await fs.writeFile(path.join(actualAuthority,'packages/brain/scripts/deploy-managed-investigation.mjs'),approved);
  const receipt=prepareRegisteredWorker(plan,{...workerOptions,apply:true});
  const automatic=await reader.prepareManagedInvestigationRelease(release.bundle_sha256);
  assert.equal(receipt.managed_investigation.config_digest,objectDigest(JSON.parse(await fs.readFile(automatic.config_path))));
  assert.deepEqual(prepareRegisteredWorker(plan,{...workerOptions,apply:true}),receipt);
  const expanded=await stageManagedInvestigation(opts);
  assert.equal(expanded.bundle_sha256,release.bundle_sha256);
  assert.notEqual(expanded.config_path,release.config_path);
  assert.deepEqual(await stageManagedInvestigation(opts),expanded);
  const readProfile=async release=>JSON.parse(await fs.readFile(release.config_path));
  const accepts=(profile,product)=>countManagedTrustAppend(Buffer.from('\n[projects."'+worktrees+'/registered-products/'+product+'/'+task+'/'+runId+'/repository"]\ntrust_level = "trusted"\n'),
    hash(''),profile.profiles[0].managed_product_worktrees,stateDir);
  assert.equal(accepts(await readProfile(expanded),repo),1);
  assert.equal(accepts(await readProfile(expanded),'actual/unknown'),0);
  assert.equal(accepts(await readProfile(original),repo),0);
  assert.equal((await reader.resolveManagedInvestigationRun(release.bundle_sha256,true,randomUUID())).config_path,expanded.config_path);
  for(const active of [false,true]){
    const historical=await reader.resolveManagedInvestigationRun(release.bundle_sha256,active,runId);
    assert.equal(historical.config_path,original.config_path);
    const pinned=await readProfile(historical);
    assert.deepEqual(loadRun({config:pinned,bundle:release.bundle_sha256,config_digest:objectDigest(pinned)},runId).request,request);
  }
  assert.deepEqual(await reader.managedInvestigationMaintenance(),{pending:1});
  const expandedConfig=await readProfile(expanded);
  const secondRun=randomUUID(),secondDirectory=path.join(stateDir,secondRun);
  const secondRequest={input:{...request.input,run_id:secondRun},frozen:{...frozen,config_digest:objectDigest(expandedConfig)}};
  await fs.mkdir(secondDirectory,{mode:0o700});
  await fs.writeFile(path.join(secondDirectory,'request.json'),JSON.stringify(secondRequest),{mode:0o600});
  await fs.writeFile(path.join(secondDirectory,'state.json'),JSON.stringify({request_digest:objectDigest(secondRequest),status:'running'}),{mode:0o600});
  const racing=reader.prepareManagedInvestigationRelease(release.bundle_sha256);
  writeFileSync(opts.runnerFile,JSON.stringify({...fleet,release_repo:checkout,release_commit:plan.release_commit}));
  await assert.rejects(racing);
  const reduced=await stageManagedInvestigation(opts);
  assert.equal(accepts(await readProfile(reduced),repo),0);
  assert.equal((await reader.resolveManagedInvestigationRun(release.bundle_sha256,false,secondRun)).config_path,expanded.config_path);
  assert.deepEqual(await reader.managedInvestigationMaintenance(),{pending:2});
  await Promise.all([oldRun,secondDirectory].map(file=>fs.rm(file,{recursive:true})));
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
