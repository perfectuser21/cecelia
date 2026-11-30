import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { codingReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';

const require = createRequire(import.meta.url);
const { launchPoteto } = require('./coding-poteto.cjs');
const source = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const shellRunner = 'packages/brain/scripts/codex-bridge/runner.sh';
const authModule = 'packages/brain/scripts/coding-workflow/lib/codex-auth.mjs';

async function fixture(run) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'poteto-production-launcher-')));
  const release = join(root,'release'), repo = join(root,'implementation'), worktrees = join(root,'worktrees');
  const account = join(root,'auth'), skills = join(root,'skills'), home = join(root,'home'), config = join(root,'authority');
  const job = { task_id:randomUUID(), run_id:randomUUID(), request_nonce:randomUUID(),
    account_id:'team1', branch:'cp-poteto-launcher', repo:'perfectuser21/cecelia', machine_id:'us-mac-m4' };
  const runDir = join(root,'state',job.task_id,job.run_id), requestFile = join(runDir,'request.json');
  const modelOutput=join(repo,'model.json');
  const done = () => existsSync(modelOutput);
  let currentRunId=job.run_id;
  const brain = createServer((_req,res)=>{
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({id:job.task_id, status:done()?'completed':'in_progress',
      payload:{current_run_id:currentRunId}, description:'保留原任务执行',
      result:codingReceipt(job.task_id)}));
  });
  try {
    for (const folder of [release,repo,worktrees,account,skills,home,config,runDir]) mkdirSync(folder,{mode:0o700,recursive:true});
    const files = {
      [shellRunner]:readFileSync(join(source,shellRunner)), [authModule]:readFileSync(join(source,authModule)),
      '.skills-source.json':'{}',
      'scripts/skills-source.py':'# launcher fixture\n',
      'scripts/ensure-skills-source.sh':'set -e\nmkdir -p "$1/.claude/skills/dev"\necho "固定开发方法" > "$1/.claude/skills/dev/SKILL.md"\n',
    };
    for (const file of ['packages/brain/package.json', 'packages/brain/src/lib/coding-pathway-completion.js',
      'packages/brain/src/lib/task-type-registry.js', 'packages/brain/src/lib/task-status-transitions.js']) {
      files[file] = readFileSync(join(source, file));
    }
    for (const [file,bytes] of Object.entries(files)) {
      const target=join(release,file);
      mkdirSync(dirname(target),{recursive:true});writeFileSync(target,bytes);
    }
    const git = (cwd,args) => execFileSync('/usr/bin/git',['-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
    git(release,['init','-q']);
    git(release,['add','.']);
    git(release,['-c','user.name=Poteto Fixture','-c','user.email=poteto-fixture@example.invalid','commit','-qm','fixture']);
    const commit=git(release,['rev-parse','HEAD']);
    git(repo,['init','-q']);
    git(repo,['remote','add','origin','https://github.com/perfectuser21/cecelia.git']);
    const cli=join(config,'codex-fixture');
    writeFileSync(cli,`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(modelOutput)},JSON.stringify({args:process.argv.slice(2),credentialsForwarded:!!process.env.OPENAI_API_KEY,githubAuthorized:process.env.GH_TOKEN==='fixture-github-credential',gitHelper:process.env.GIT_CONFIG_VALUE_1}));if(process.env.GH_TOKEN)console.log(process.env.GH_TOKEN);\n`,{mode:0o500});
    writeFileSync(join(account,'auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'synthetic-fixture-key'}),{mode:0o600});
    writeFileSync(requestFile,JSON.stringify(job),{mode:0o600});
    await new Promise(r=>brain.listen(0,'127.0.0.1',r));
    const profileFile=join(config,'profile.json');
    writeFileSync(profileFile,JSON.stringify({release_repo:release,release_commit:commit,skills_repo:skills,
      home,codex:cli,model:'fixture-model',worktree_root:worktrees,brain_url:`http://127.0.0.1:${brain.address().port}`,
      repositories:{[job.repo]:repo},accounts:{[job.account_id]:{mode:'api-only',home:account}}}),{mode:0o600});
    await run({requestFile,options:{profileFile,profileUid:process.getuid()},modelOutput,worktrees,job,
      setRunId(value){currentRunId=value;}});
  } finally {
    brain.closeAllConnections();
    await new Promise(r=>brain.close(r));
    rmSync(root,{recursive:true,force:true});
  }
}

describe('正式 Poteto Launcher',()=>{
  it('执行锁定 Git 提交中的 Runner，按原单结单并给模型隔离权限',async()=>{
    await fixture(async ({requestFile,options,modelOutput,worktrees,job})=>{
      expect(await launchPoteto(requestFile,options)).toBe(0);
      const result=JSON.parse(readFileSync(modelOutput,'utf8'));
      expect(result.credentialsForwarded).toBe(false);
      expect(result.args.slice(0,3)).toEqual(['exec','--model','fixture-model']);
      expect(result.args).toContain('forced_login_method="api"');
      expect(result.args).toContain('default_permissions="commander_activity"');
      expect(result.args).not.toContain('danger-full-access');
      expect(result.args.some(value=>value.includes(job.task_id))).toBe(true);
      expect(existsSync(join(worktrees,'.poteto-adapters',job.run_id,'.claude/skills/dev/SKILL.md'))).toBe(true);
    });
  });

  it('托管编码调用拿到既有 GitHub 授权，验收记录和模型参数中没有凭据正文', async () => {
    const prior = process.env.GH_TOKEN;
    try {
      process.env.GH_TOKEN = 'fixture-github-credential';
      await fixture(async ({requestFile,options,modelOutput})=>{
        expect(await launchPoteto(requestFile,options)).toBe(0);
        const result=JSON.parse(readFileSync(modelOutput,'utf8'));
        expect(result.githubAuthorized).toBe(true);
        expect(result.gitHelper).toBe('!gh auth git-credential');
        const log = readFileSync(join(dirname(requestFile),'runner.log'),'utf8');
        expect(log).toContain('[redacted]');
        expect(log).not.toContain('fixture-github-credential');
        expect(JSON.stringify(result)).not.toContain('fixture-github-credential');
      });
    } finally {
      if (prior === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = prior;
    }
  });

  it('Brain 上运行编号变更时拒绝过期派单',async()=>{
    await fixture(async ({requestFile,options,modelOutput,setRunId})=>{
      setRunId(randomUUID());
      await expect(launchPoteto(requestFile,options)).rejects.toThrow('poteto_brain_binding_mismatch');
      expect(existsSync(modelOutput)).toBe(false);
    });
  });
});
