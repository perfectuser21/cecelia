import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { RECEIPT_FILES } from '../../scripts/fleet-worker/coding-poteto.cjs';

const repo=resolve(import.meta.dirname,'../../../..');
const execute=(command,args,options)=>new Promise((ok,fail)=>{
  const child=spawn(command,args,{...options,stdio:['ignore','pipe','pipe']});let out='',err='';
  child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x);
  child.on('error',fail);child.on('close',status=>ok({status,out,err}));
});

describe('受管无改动提议只停止重试',()=>{
  it.each([['正常退出且身份匹配',true,0,1,true],['正常退出但运行不匹配',false,0,1,false],
    ['失败退出且身份匹配',true,1,2,false],['失败退出且运行不匹配',false,1,2,false]])('%s 时不改变交付门禁',async (_name,valid,exitCode,expectedCalls,pending)=>{
    const root=mkdtempSync('/tmp/pstack-nochange-runner-'),id=randomUUID(),run=randomUUID(),base='a'.repeat(40),calls=join(root,'calls');
    const actor='brain-tick-7',branch='cp-no-change';
    const server=createServer((req,res)=>{
      if(req.url===`/api/brain/tasks/${id}/managed-workspace-resume?run_id=${run}`){res.writeHead(204);res.end();return;}
      const proposal={schema_version:'pstack-no-change-proposal/v1',task_id:id,run_id:valid?run:randomUUID(),
        actor,base_sha:base,verdict:'review_requested',evidence:'调查记录'};
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id,title:'调查',description:'无问题不造改动',
        status:'in_progress',claimed_by:actor,claimed_at:'2026-12-27T00:00:00Z',
        payload:{current_run_id:run,branch,base_sha:base,base_repo:'perfectuser21/cecelia'},
        result:existsSync(calls)?{coding_no_change_proposal:proposal}:{}}));
    });
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    try{
      const target=join(root,'packages/brain/scripts/codex-bridge/runner.sh');mkdirSync(join(root,'packages/brain/scripts/codex-bridge'),{recursive:true});
      writeFileSync(target,readFileSync(join(repo,'packages/brain/scripts/codex-bridge/runner.sh'),'utf8')
        .replace('if ! require_managed_model_hook; then','if false; then'));
      for(const file of RECEIPT_FILES){const dest=join(root,'packages/brain',file);mkdirSync(resolve(dest,'..'),{recursive:true});copyFileSync(join(repo,'packages/brain',file),dest);}
      mkdirSync(join(root,'scripts'));writeFileSync(join(root,'.skills-source.json'),'{}');
      writeFileSync(join(root,'scripts/ensure-skills-source.sh'),'mkdir -p "$1/.claude/skills/dev"\nprintf fixed > "$1/.claude/skills/dev/SKILL.md"\n');
      const managed=join(root,'managed.json');writeFileSync(managed,JSON.stringify(['-c','default_permissions=\"fixture\"','-c','permissions={}']));
      const bin=join(root,'bin');mkdirSync(bin);const provider=join(bin,'codex-fixture');
      writeFileSync(provider,`#!/bin/sh\necho launch >> "$CALLS"\nexit ${exitCode}\n`);chmodSync(provider,0o755);
      writeFileSync(join(bin,'sleep'),'#!/bin/sh\nexit 0\n',{mode:0o755});
      const env={PATH:`${bin}:${process.env.PATH}`,HOME:root,LANG:'C.UTF-8',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',
        CODEX_BIN:provider,CODEX_HOME:join(root,'account'),CODEX_MAX_RETRIES:'2',CALLS:calls,
        CODEX_MANAGED_ARGS_FILE:managed,POTETO_EXPECTED_RUN:run,POTETO_EXPECTED_OWNER:actor,
        BRAIN_API_URL:`http://127.0.0.1:${server.address().port}`};
      const init=await execute('git',['init','-q',root],{env});expect(init.status).toBe(0);
      const result=await execute('bash',[target,'--task-id',id,'--branch',branch],{cwd:root,env});
      expect(result.status).toBe(1);
      expect(readFileSync(calls,'utf8').trim().split('\n'),result.out+result.err).toHaveLength(expectedCalls);
      expect(result.err.includes('coding_no_change_review_pending'),result.out+result.err).toBe(pending);
    }finally{server.closeAllConnections();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true});}
  });
});
