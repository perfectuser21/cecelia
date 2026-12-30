import {afterEach,describe,expect,it} from 'vitest';
import {mkdtempSync,mkdirSync,copyFileSync,writeFileSync,readFileSync,rmSync,existsSync,readdirSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {spawnSync,execFileSync} from 'node:child_process';
const repo=resolve(import.meta.dirname,'../../../..'),digest=`sha256:${'b'.repeat(64)}`;
let dir;
afterEach(()=>{if(dir)rmSync(dir,{recursive:true,force:true});});
function run(mode){
 dir=mkdtempSync(join(tmpdir(),'brain-admission-'));
 for(const sub of ['scripts/lib','packages/brain','bin','logs','state'])mkdirSync(join(dir,sub),{recursive:true});
 for(const file of ['brain-deploy.sh','staging-deploy.sh','lib/brain-staging.sh','lib/brain-snapshot.sh','lib/brain-candidate-docker.sh','lib/brain-drain-client.sh','lib/brain-post-deploy.sh','staging-verify.sh']){
  const from=join(repo,'scripts',file);if(existsSync(from))copyFileSync(from,join(dir,'scripts',file));
 }
 const deployEntry=join(dir,'scripts/brain-deploy.sh');
 writeFileSync(deployEntry,readFileSync(deployEntry,'utf8').replace('DEPLOY_STATUS_FILE="/tmp/cecelia-deploy-status.json"',`DEPLOY_STATUS_FILE="${dir}/logs/deploy-status.json"`));
 writeFileSync(join(dir,'packages/brain/package.json'),JSON.stringify({version:'1.445.48'}));
 writeFileSync(join(dir,'scripts/lib/bluegreen.sh'),'send_bark(){ :; }\n');
 writeFileSync(join(dir,'scripts/lib/internal-auth-token.sh'),'ensure_cecelia_internal_token(){ :; }\n');
 writeFileSync(join(dir,'scripts/lib/brain-image-retention.sh'),'RETENTION_COMPOSE_ARGS=()\nretention_begin(){ :; }\nretention_finish(){ :; }\n');
 writeFileSync(join(dir,'scripts/brain-build.sh'),'echo build >> "$EVENTS"\n');
 for(const file of ['.env.docker','.env.staging'])writeFileSync(join(dir,file),'DB_NAME=cecelia_staging\n');
 const docker=`#!/usr/bin/env bash
set -e
echo "$*" >> "$COMMANDS"
case "$1" in
 info) exit 0;;
 ps)
  if [[ "$*" == *cecelia-admission-* ]]; then
   for name in cecelia-admission-brain cecelia-admission-db; do
    [[ "$*" != *"$name"* || ! -f "$STATE/$name" ]] || echo "$name"
   done
   exit 0
  fi
  [[ "$MODE" != sidecar-query-failure ]] || exit 42
  [[ "$MODE" != sidecar-running ]] || echo cecelia-bluegreen-sidecar
  exit 0;;
 image) [[ "$MODE" != missing-image ]] || exit 1; if [[ "$*" == *Config.Env* ]]; then echo "GIT_SHA=$SHA"; else echo "$DIGEST"; fi; exit 0;;
 network)
  if [[ "$2" == ls ]]; then [[ ! -f "$STATE/network" ]] || echo cecelia-admission
  elif [[ "$2" == inspect ]]; then
   [[ -f "$STATE/network" ]] || exit 1
   if [[ "$*" == *cecelia.staging.request* ]]; then cat "$STATE/network"; elif [[ "$*" == *cecelia.staging* ]]; then echo admission-v1; fi
  elif [[ "$2" == create ]]; then for arg in "$@"; do case "$arg" in cecelia.staging.request=*) echo "$arg" | cut -d= -f2 > "$STATE/network";; esac; done
  elif [[ "$2" == rm ]]; then rm -f "$STATE/network"; fi
  exit 0;;
 inspect)
  if [[ "$2" == cecelia-node-brain && "$*" == *'.Mounts'* ]]; then
   [[ "$MODE" != *-no-mount ]] || exit 1
   echo 'bind /mnt/openclaw_data/docker false'; exit 0
  fi
  if [[ "$*" == *'{{.Id}}'*cecelia.staging.request* ]]; then
   printf '%064d "admission-v1" "%s"\\n' 1 "$(cat "$STATE/$2")"; exit
  fi
  if [[ "$*" == *cecelia.staging.request* ]]; then cat "$STATE/$2"; exit; fi
  if [[ "$*" == *cecelia.staging* ]]; then echo admission-v1; exit; fi
  if [[ "$*" != *--format* ]]; then [[ -f "$STATE/$2" ]]; exit; fi
  if [[ "$*" == *'{{.Id}}'* ]]; then printf '%064d\n' 1; exit; fi
  if [[ "$*" == *State.Health* ]]; then echo healthy; elif [[ "$*" == *'{{.Image}}'* || "$*" == *'{{.Id}}'* ]]; then if [[ "$MODE" == wrong-digest ]]; then echo "sha256:wrong"; else echo "$DIGEST"; fi; else exit 1; fi; exit 0;;
 rm) for arg in "$@"; do case "$arg" in cecelia-admission-*) rm -f "$STATE/$arg";; esac; done; exit 0;;
 stop|tag) exit 0;;
 run)
  name=""; previous=""; owner=""
  for arg in "$@"; do
   [[ "$previous" != --name ]] || name="$arg"
   case "$arg" in cecelia.staging.request=*) owner=$(echo "$arg" | cut -d= -f2);; esac
   previous="$arg"
  done
  [[ -z "$name" ]] || printf '%s' "$owner" > "$STATE/$name"
  if [[ "$*" == *src/migrate.js* ]]; then
   if [[ "$*" == *'.env.docker'* ]]; then echo production-migrate >> "$EVENTS"; exit 88; fi
   echo staging-migrate >> "$EVENTS"; [[ "$MODE" != migration-failure ]] || exit 9
  fi
  echo container; exit 0;;
 exec)
  if [[ "$*" == *pg_database_size* ]]; then echo 100000000; exit 0; fi
  if [[ "$*" == 'exec cecelia-node-brain awk '*'/proc/self/mountinfo' ]]; then echo /dev/sda; exit 0; fi
  if [[ "$*" == 'exec cecelia-node-brain df -Pk' ]]; then
   [[ "$MODE" != *-no-mount ]] || exit 1
   printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda 30000000 5000000 25000000 17%% /run/cecelia-docker-data\n'; exit 0
  fi
  if [[ "$*" == *'df -Pk'* ]]; then if [[ "$MODE" == disk-full ]]; then printf 'Filesystem 1024-blocks Used Available Capacity Mounted\nfixture 1000 950 50 95%% /\n'; exit; fi; printf "Filesystem 1024-blocks Used Available Capacity Mounted\nfixture 30000000 5000000 25000000 10%% /\n"; exit 0; fi
  if [[ "$*" == *pg_dump* ]]; then echo dump; exit 0; fi
  if [[ "$*" == *pg_restore* ]]; then
   [[ "$*" == *'exec -i'* && "$*" != *--jobs* ]] || exit 59
   cat >/dev/null
   if [[ "$MODE" == socket-bootstrap || "$MODE" == tcp-never-ready ]]; then
    [[ "$*" == *'-h 127.0.0.1'* && -f "$EVENTS.tcp-ready" ]] || { echo restore-before-stable >> "$EVENTS"; exit 57; }
    echo staging-restore >> "$EVENTS"
   fi
   [[ "$MODE" != restore-failure ]]; exit
  fi
  if [[ "$*" == *pg_isready* ]]; then
   if [[ "$MODE" == socket-bootstrap || "$MODE" == tcp-never-ready ]]; then
    if [[ "$*" != *'-h 127.0.0.1'* ]]; then echo temporary-socket-ready >> "$EVENTS"; exit 0; fi
    if [[ ! -f "$EVENTS.tcp-wait" ]]; then touch "$EVENTS.tcp-wait"; echo temporary-socket-rejected >> "$EVENTS"; exit 2; fi
    [[ "$MODE" != tcp-never-ready ]] || exit 2
    touch "$EVENTS.tcp-ready"; echo database-tcp-ready >> "$EVENTS"
   fi
   exit 0
  fi
  if [[ "$*" == *staging-business.mjs* ]]; then
   echo staging-business >> "$EVENTS"
   printf 'STAGING_BUSINESS_RECEIPT {"protocol":"brain-staging-business/v1","status":"passed","git_sha":"%s","task_id":"11111111-1111-4111-8111-111111111111","run_id":"22222222-2222-4222-8222-222222222222","task_status":"completed_no_pr","run_status":"success","artifact_verified":true,"artifact_sha256":"${'c'.repeat(64)}","execution_stopped":true,"external_services":"not_evaluated"}' "$SHA"; exit 0
  fi
  if [[ "$*" == *health* ]]; then
   echo staging-health >> "$EVENTS"
   actual="$SHA"; [[ "$MODE" != wrong-sha ]] || actual=cccccccccccccccccccccccccccccccccccccccc
   isolated=true; [[ "$MODE" != not-isolated ]] || isolated=false
   printf '{"status":"healthy","git_sha":"%s","version":"1.445.48","runtime":{"isolated":%s,"background_automation":false}}' "$actual" "$isolated"; exit 0
  fi
  if [[ "$*" == *tick/status* ]]; then echo '{"enabled":false}'; exit 0; fi
  if [[ "$*" == *current_database* ]]; then
   database=cecelia_staging; [[ "$MODE" != production-db ]] || database=cecelia
   printf '{"database":"%s","host":"stage-db","tasks_table":true}' "$database"; exit 0; fi
  if [[ "$*" == *tasks* ]]; then if [[ "$MODE" == bad-tasks ]]; then echo '{"error":"database unavailable"}'; elif [[ "$MODE" == bad-task-row ]]; then echo '[{"error":"no task"}]'; else echo '[]'; fi; exit 0; fi
  exit 0;;
esac
exit 0
`;
 writeFileSync(join(dir,'bin/docker'),docker,{mode:0o755});
 writeFileSync(join(dir,'bin/sleep'),'#!/bin/sh\nexit 0\n',{mode:0o755});
 writeFileSync(join(dir,'bin/flock'),'#!/bin/sh\necho lock-acquired >> "$COMMANDS"\nexit 0\n',{mode:0o755});
 // Preserve the real ordering/store code, with a private daemon and Git/main source.
 const native=join(dir,'scripts/brain-image-retention');mkdirSync(native,{recursive:true});
 for(const name of ['release-order.mjs','storage.mjs','policy.mjs'])copyFileSync(join(repo,'scripts/brain-image-retention',name),join(native,name));
 const store=join(dir,'native-store');mkdirSync(store,{mode:0o700});
 writeFileSync(join(native,'runtime.mjs'),`import {createStore} from './storage.mjs';export const ROOT=${JSON.stringify(realpathSync(store))};export async function createRuntime(){return {store:createStore(ROOT),docker:{snapshot:async()=>({containers:[{id:'c'.repeat(64),name:'/cecelia-node-brain',running:true,image_id:'sha256:'+'b'.repeat(64)}],images:[{id:'sha256:'+'b'.repeat(64),git_sha:process.env.SHA}]})}};}`);
 const git=(...args)=>execFileSync('git',['-C',dir,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git('init','-q','-b','main');git('config','core.hooksPath','/dev/null');git('config','user.name','fixture');git('config','user.email','fixture@example.invalid');git('add','.');git('commit','-qm','private admission source');const sha=git('rev-parse','HEAD');
 const origin=join(dir,'origin.git');git('init','--bare','-q',origin);git('remote','add','origin',origin);git('push','-q','origin','main');
 const env={...process.env,PATH:`${dir}/bin:${process.env.PATH}`,EXPECTED_SHA:sha,SHA:sha,DIGEST:digest,MODE:mode,
  EVENTS:join(dir,'events'),COMMANDS:join(dir,'commands'),STATE:join(dir,'state'),CECELIA_INTERNAL_TOKEN:'synthetic_production_token',CECELIA_INTERNAL_ENV_FILE:join(dir,'internal.env')};
 if(mode.endsWith('-no-mount')){
  env.ENV_REGION='us';
  env.COMPOSE_FILE=mode==='mac-no-mount'?'docker-compose.yml':'docker-compose.us-vps.yml';
 }
 const result=spawnSync('bash',[join(dir,'scripts/brain-deploy.sh')],{env,encoding:'utf8',timeout:10000});
 return {...result,events:existsSync(env.EVENTS)?readFileSync(env.EVENTS,'utf8'): '',commands:existsSync(env.COMMANDS)?readFileSync(env.COMMANDS,'utf8'):'',remaining:readdirSync(env.STATE),receipt:existsSync(join(dir,'logs/brain-staging-receipt.json'))?JSON.parse(readFileSync(join(dir,'logs/brain-staging-receipt.json'),'utf8')):null};
}
describe('brain-staging-admission 实际脚本准入',()=>{
it.each(['migration-failure','restore-failure','wrong-sha','not-isolated','wrong-digest','missing-image','disk-full','bad-tasks','bad-task-row','production-db'])('候选%s阻断生产迁移与切换',mode=>{
 const result=run(mode);expect(result.events,result.stderr+result.stdout).not.toContain('production-migrate');
 expect(result.status).not.toBe(0);expect(result.remaining).toEqual([]);if(mode!=='missing-image')expect(result.receipt.status).toBe('failed');expect(result.commands).not.toMatch(/stop cecelia-node-brain(?:\n|$)/);
});
it.each(['sidecar-running','sidecar-query-failure'])('共同锁之后%s必须拒绝候选与生产动作',mode=>{
 const result=run(mode);expect(result.status).not.toBe(0);
 expect(result.events).not.toContain('build');expect(result.events).not.toContain('production-migrate');
 expect(result.commands).not.toContain('run ');expect(result.commands).not.toMatch(/(?:stop|rm).*sidecar/);
 expect(result.receipt).toBeNull();expect(result.remaining).toEqual([]);
 expect(result.commands.indexOf('lock-acquired')).toBeLessThan(result.commands.indexOf('ps '));
});
it('Mac 默认 Compose 无美国数据盘挂载也能通过准入',()=>{
 const result=run('mac-no-mount');
 expect(result.status,result.stderr+result.stdout).toBe(88);
 expect(result.commands).not.toContain('/run/cecelia-docker-data');
 expect(result.commands).not.toContain('exec cecelia-node-brain df -Pk');
 expect(result.receipt.status).toBe('success');
});
it('美国机 Compose 缺少数据盘挂载时不得导出',()=>{
 const result=run('us-no-mount');
 expect(result.receipt.phase).toBe('disk-budget');
 expect(result.commands).not.toContain('pg_dump');
 expect(result.events).not.toContain('production-migrate');
});
it('固定sidecar已退出不阻塞正常候选路径',()=>{
 const result=run('sidecar-exited');expect(result.status,result.stderr+result.stdout).toBe(88);
 expect(result.events).toContain('production-migrate');expect(result.receipt.status).toBe('success');
});
it('初始化只有socket服务时继续等待，正式TCP就绪后才恢复与迁移',()=>{
 const result=run('socket-bootstrap');expect(result.status,result.stderr+result.stdout).toBe(88);
 expect(result.events.split('\n').filter(Boolean)).toEqual(['build','temporary-socket-rejected','database-tcp-ready','staging-restore','staging-migrate','staging-health','staging-business','production-migrate']);
 expect(result.receipt.status).toBe('success');expect(result.remaining).toEqual([]);
});
it('只有临时socket、正式TCP一直未启动时拒绝导出和生产迁移',()=>{
 const result=run('tcp-never-ready');expect(result.status).not.toBe(0);
 expect(result.commands).not.toContain('pg_dump');expect(result.commands).not.toContain('pg_restore');
 expect(result.events).not.toContain('production-migrate');expect(result.receipt.phase).toBe('database-start');
 expect(result.receipt.status).toBe('failed');expect(result.remaining).toEqual([]);
});
it('同一镜像通过隔离候选验收后才开始生产迁移',()=>{
 const result=run('success');expect(result.status,result.stderr+result.stdout).toBe(88);
 expect(result.events.split('\n').filter(Boolean)).toEqual(['build','staging-migrate','staging-health','staging-business','production-migrate']);
 expect(result.remaining).toEqual([]);expect(result.receipt.database).toMatchObject({database:'cecelia_staging',host:'stage-db',tasks_table:true,business:{status:'passed',artifact_verified:true,execution_stopped:true}});
 expect(result.commands).toContain('--internal');expect(result.commands).toContain('BRAIN_PREVIEW=1');
 const candidates=result.commands.split('\n').filter(line=>line.startsWith('run ')&&!line.includes('.env.docker'));
 expect(candidates.length).toBe(3);for(const command of candidates){expect(command).not.toMatch(/--env-file|CECELIA_INTERNAL_TOKEN|CECELIA_INTERNAL_ENV_FILE|synthetic_production_token|\.credentials|--network host/);}
 expect(result.commands).toContain(digest);expect(result.commands).not.toContain('--env-file '+join(dir,'.env.staging'));
});

});
