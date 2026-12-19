import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const entry=fileURLToPath(new URL('../../ops/release-native-worker.mjs',import.meta.url));
const report={
  runs:[101,102,103,104].map(number=>({number,mcpActivityDigestMatches:true,adbCli:true,
    noRolloutErrors:true,businessResources:false,agentStatus:'needs_review',closeout:'blocked'})),
  closeoutProbe:{synthetic_reported_status:'completed',synthetic_reconciled_status:'blocked',
    synthetic_reconciliation_reason:'foundation_workflow_verification_required'}
};

function release(t,scenario) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'native-worker-ci-')));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const repo=join(root,'fixture'), out=join(root,'output'),active=join(root,'active');
  fs.mkdirSync(join(repo,'tests/regression/foundation-native-skills'),{recursive:true});
  fs.mkdirSync(join(repo,'packages/brain'),{recursive:true});
  const manifest={name:'fixture-root',version:'1.0.0',workspaces:['packages/brain'],private:true};
  fs.writeFileSync(join(repo,'package.json'),JSON.stringify(manifest));
  fs.writeFileSync(join(repo,'packages/brain/package.json'),'{"name":"fixture-brain","version":"1.0.0"}');
  const env={...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',npm_config_offline:'true'};
  for(const k of Object.keys(env))if(k.startsWith('GIT_')&&!k.startsWith('GIT_CONFIG_'))delete env[k];
  const run=(name,...args)=>execFileSync(name,args,{cwd:repo,env,encoding:'utf8'}).trim();
  run('npm','install','--offline','--package-lock-only','--no-audit','--ignore-scripts');
  const runner=`import fs from 'node:fs';const read=k=>process.argv[process.argv.indexOf(k)+1];
    const out=read('--output-dir');fs.mkdirSync(out);
    const report=${JSON.stringify(report)};report.centralRevision=read('--skills-revision');
    if('${scenario}'==='fail')process.exit(8);
    if('${scenario}'==='partial')report.runs.pop();
    if('${scenario}'==='probe')report.closeoutProbe.synthetic_reconciled_status='completed';
    if('${scenario}'==='tamper')fs.appendFileSync(new URL(import.meta.url),' ');
    fs.writeFileSync(out+'/report.json',JSON.stringify(report));`;
  fs.writeFileSync(join(repo,'tests/regression/foundation-native-skills/run.mjs'),runner);
  run('git','init','-q','-b','main');run('git','add','.');
  run('git','-c','user.name=fixture','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const sha=run('git','rev-parse','HEAD');
  run('git','update-ref','refs/remotes/origin/main',sha);
  const program=join(root,'fake-activate');
  const source='#!/bin/sh\nset -eu\ntest -f "$1/ready.json"\ntest -d "$1/candidate"\nprintf "%s" "$2" > "$ACTIVE"\n';
  fs.writeFileSync(program,source,{mode:0o700});fs.writeFileSync(active,'previous');
  const pin=createHash('sha256').update(source).digest('hex');
  // Linux CI 仅在夹具子进程内模拟 Mac，真实发布程序没有替代平台参数。
  const macFixture=process.platform==='darwin'?[]:[
    '--import', 'data:text/javascript,'+encodeURIComponent("Object.defineProperty(process,'platform',{value:'darwin'})")
  ];
  const params=[...macFixture,entry,'--activator',program,'--activator-sha256',scenario==='wrong'?'0'.repeat(64):pin,
    '--repository',repo,'--worker-sha',sha,'--worker-config',join(repo,'package.json'),
    '--skills-root',repo,'--skills-sha',sha,'--node-version',process.versions.node,
    '--npm-version',run('npm','--version'),'--output-dir',out];
  const result=spawnSync(process.execPath,params,{env:{...env,ACTIVE:active},encoding:'utf8',timeout:35000});
  return {result,out,sha,active:fs.readFileSync(active,'utf8')};
}
test('受管候选只有回归完整通过后才调用固定激活器',t=>{
  const {result,active,sha}=release(t,'pass');assert.equal(result.status,0,result.stderr);assert.equal(active,sha);
});
for(const scenario of ['fail','partial','probe','tamper','wrong'])test('受管失败保留现役服务 '+scenario,t=>{
  const {result,active,out}=release(t,scenario);assert.equal(result.status,1);assert.equal(active,'previous');
  if(scenario!=='wrong'){
    assert.ok(fs.existsSync(join(out,'stage.log')));
    assert.equal(fs.existsSync(join(out,'ready.json')),false);
    assert.equal(JSON.parse(fs.readFileSync(join(out,'failed.json'))).status,'failed');
  }else assert.match(result.stderr,/activator_invalid/);
});
