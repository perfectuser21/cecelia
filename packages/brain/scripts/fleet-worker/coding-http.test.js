import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createFleetWorkerServer } = require('./fleet-worker.cjs');

const token = 'isolated-coding-ingress-fixture-token';
const primary = 'us-mac-m4';

async function withServer(options, exercise) {
  const server = createFleetWorkerServer({ attemptToken: token, machineId: primary, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await exercise((body, bearer = token, route = '/coding/runs/start') => fetch(`${base}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    }));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

const request = () => ({
  task_id: randomUUID(), run_id: randomUUID(), request_nonce: randomUUID(),
  machine_id: primary, repo: 'perfectuser21/cecelia', branch: 'cp-coding-fixture', account_id: 'team1',
});

describe('独立验收经受管主工作机入口', () => {
  const pin = () => ({ task_id: randomUUID(), repo: 'perfectuser21/cecelia', pr: 7081,
    base: 'a'.repeat(40), head: 'b'.repeat(40), machine_id: primary, run_id: randomUUID(), request_nonce: randomUUID() });
  it('主工作机对 Toonflow 后置请求和合并身份原样回签，拒其他仓与错身份', async () => {
    const identity = { ...pin(), repo: 'perfectuser21/zenithjoy-toonflow',
      phase: 'post-merge', merge_sha: 'c'.repeat(40), merge_tree: 'd'.repeat(40) };
    const potetoQaRunner = { start: vi.fn(async () => ({ status: 'accepted' })),
      inspect: vi.fn(async () => ({ status: 'running' })) };
    await withServer({ potetoQaRunner }, async call => {
      for (const invalid of [{ repo: 'perfectuser21/cecelia' }, { phase: 'unsupported' },
        { merge_tree: null }, { merge_sha: identity.head }]) {
        expect((await call({ ...identity, ...invalid }, token, '/coding/qa/start')).status).toBe(400);
      }
      expect(potetoQaRunner.start).not.toHaveBeenCalled();
      const started = await call(identity, token, '/coding/qa/start');
      expect(started.status).toBe(202);
      const { receipt, signature } = await started.json();
      expect(receipt).toMatchObject({ ...identity, status: 'accepted' });
      expect(signature).toBe(createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex'));
      const observed = await call(identity, token, '/coding/qa/inspect');
      expect((await observed.json()).receipt).toMatchObject({ ...identity, status: 'running' });
    });
  });

  it('只把 Worker 确认的后置进程组消失作为签名恢复证据', async () => {
    const identity = { ...pin(), repo: 'perfectuser21/zenithjoy-toonflow',
      phase: 'post-merge', merge_sha: 'c'.repeat(40), merge_tree: 'd'.repeat(40) };
    const potetoQaRunner = { inspect: vi.fn().mockResolvedValueOnce({ status: 'exited', exit_code: null,
      error: 'coding_supervisor_lost' }).mockResolvedValueOnce({ status: 'exited', exit_code: 78,
      error: 'coding_supervisor_lost' }) };
    await withServer({ potetoQaRunner }, async call => {
      const loss = await call(identity, token, '/coding/qa/inspect').then(res => res.json());
      expect(loss.receipt).toMatchObject({ ...identity, exit_code: null, interruption: 'supervisor_lost' });
      expect(loss.signature).toBe(createHmac('sha256', token).update(JSON.stringify(loss.receipt)).digest('hex'));
      const failed = await call(identity, token, '/coding/qa/inspect').then(res => res.json());
      expect(failed.receipt).not.toHaveProperty('interruption');
    });
  });

  it('未认证、自填指令和非主工作机均不能请求 QA', async () => {
    const potetoQaRunner = { start: vi.fn(async () => ({ status: 'accepted' })),
      inspect: vi.fn(async () => ({ status: 'exited', exit_code: 0, signal: null })) };
    const identity = pin();
    await withServer({ potetoQaRunner }, async call => {
      expect((await call(identity, null, '/coding/qa/start')).status).toBe(401);
      expect((await call({ ...identity, command: 'developer supplied' }, token, '/coding/qa/start')).status).toBe(400);
      expect(potetoQaRunner.start).not.toHaveBeenCalled();
      const response = await call(identity, token, '/coding/qa/start');
      expect(response.status).toBe(202);
      const { receipt, signature } = await response.json();
      expect(receipt).toEqual({ schema_version: 'fleet-coding-qa-start/v1', status: 'accepted', ...identity });
      expect(signature).toBe(createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex'));
      const inspect = await call(identity, token, '/coding/qa/inspect');
      expect((await inspect.json()).receipt).toMatchObject({ run_id: identity.run_id, status: 'exited', exit_code: 0 });
    });
    for (const options of [{}, { potetoQaRunner, machineId: 'xian-mac-m4' }]) {
      await withServer(options, async call => expect((await call(identity, token, '/coding/qa/start')).status).toBe(503));
    }
    expect(potetoQaRunner.start.mock.calls).toEqual([[identity]]);
  });
});

describe('编码派单经现有 Fleet Worker 认证入口', () => {
  it('认证、主工作机、仓库和分支均通过后才调用编码 Runner，回签完整身份', async () => {
    const codingRunner = { start: vi.fn(async () => ({ status: 'accepted' })) };
    await withServer({ codingRunner }, async call => {
      const identity = request();
      expect((await call(identity, null)).status).toBe(401);
      expect((await call(identity, 'invalid')).status).toBe(401);
      expect((await call({ ...identity, machine_id: 'xian-mac-m4' })).status).toBe(400);
      expect((await call({ ...identity, repo: 'unknown/repo' })).status).toBe(400);
      expect((await call({ ...identity, branch: 'cp-../../fixture' })).status).toBe(400);
      expect((await call({ ...identity, command: 'ignored argument fixture' })).status).toBe(400);
      expect(codingRunner.start).not.toHaveBeenCalled();
      const response = await call(identity);
      expect(response.status).toBe(202);
      const { receipt, signature } = await response.json();
      expect(receipt).toEqual({ schema_version: 'fleet-coding-start/v1', ...identity, status: 'accepted' });
      expect(signature).toBe(createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex'));
      expect(codingRunner.start.mock.calls).toEqual([[identity]]);
    });
  });

  it('手机宿主与未配置的主工作机无法启动编码', async () => {
    const codingRunner = { start: vi.fn(async () => ({ status: 'accepted' })) };
    await withServer({ machineId: 'xian-mac-m4', codingRunner }, async call => {
      expect((await call(request())).status).toBe(503);
    });
    await withServer({}, async call => {
      expect((await call(request())).status).toBe(503);
    });
    expect(codingRunner.start).not.toHaveBeenCalled();
  });

  it('Runner 拒绝或缺少启动确认时不会回签成功', async () => {
    const codingRunner = { start: vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('worker_draining'), { statusCode: 429 }))
      .mockResolvedValueOnce({ status: 'unconfirmed' }) };
    await withServer({ codingRunner }, async call => {
      const busy = await call(request());
      expect(busy.status).toBe(429);
      expect(await busy.json()).toEqual({ error: 'worker_draining' });
      const unconfirmed = await call(request());
      expect(unconfirmed.status).toBe(409);
      expect(await unconfirmed.json()).toEqual({ error: 'coding_start_unconfirmed' });
    });
  });
});

it('新仓开发入口同时要求受保护的显式单仓工作区和 Team6', () => {
  const { validCodingStart } = require('./coding-http.cjs');
  const { resolveRegisteredWorkerBaseBranch } = require('./managed-coding-repositories.cjs');
  const repo = 'perfectuser21/zenithjoy-skills';
  const profile = { repositories: { [repo]: '/var/lib/products/skills' },
    registered_products: { [repo]: {base_branch: 'release/online', github_credential: 'worker'} } };
  const resolve = slug => resolveRegisteredWorkerBaseBranch(profile, slug);
  const job = {...request(), repo, account_id:'team6'};
  expect(validCodingStart(job, resolve)).toBe(true);
  expect(validCodingStart({...job, account_id:'team1'}, resolve)).toBe(false);
  expect(validCodingStart({...job, repo:'third/zenithjoy-skills'}, resolve)).toBe(false);
  expect(resolveRegisteredWorkerBaseBranch({repositories:{}, registered_products:profile.registered_products},repo)).toBeNull();
  expect(resolveRegisteredWorkerBaseBranch({...profile,registered_products:{[repo]:{base_branch:'../bad', github_credential:'worker'}}},repo)).toBeNull();
});

it('登记仓 QA 要求独立运行与开发运行分别绑定，按原身份回签并拒绝旧格式混入', async () => {
  const {handleCodingRequest}=require('./coding-http.cjs');
  const repo='perfectuser21/zenithjoy-skills';
  const identity={task_id:randomUUID(),run_id:randomUUID(),development_run_id:randomUUID(),request_nonce:randomUUID(),
    machine_id:primary,repo,pr:22,base:'a'.repeat(40),head:'b'.repeat(40)};
  const runner={start:vi.fn(async()=>({status:'accepted'})),inspect:vi.fn(async()=>({status:'running'}))};
  async function call(pin,action='start') {
    const response={};
    await handleCodingRequest({method:'POST'},response,{readJson:async()=>pin,writeJson:(_,status,body)=>Object.assign(response,{status,body}),
      machineId:primary,token,runner,action,qa:true,readQaBranch:async slug=>slug===repo?'main':null});
    return response;
  }
  for (const action of ['start','inspect']) {
    const {status,body}=await call(identity,action);
    expect(status).toBe(action==='start'?202:200);
    expect(body.receipt).toMatchObject(identity);
    expect(body.signature).toBe(createHmac('sha256',token).update(JSON.stringify(body.receipt)).digest('hex'));
    expect(runner[action]).toHaveBeenCalledWith(identity);
  }
  const author={...identity,phase:'case-author',author_task_id:randomUUID(),failed_qa_run_id:randomUUID(),criteria_sha256:'c'.repeat(64)};
  for (const action of ['start','inspect']) {
    const {body,status}=await call(author,action);
    expect(status).toBe(action==='start'?202:200);
    expect(body.receipt).toMatchObject(author);
    expect(body.signature).toBe(createHmac('sha256',token).update(JSON.stringify(body.receipt)).digest('hex'));
  }
  for(const change of [{criteria_sha256:undefined},{repo:'perfectuser21/cecelia'},
    {failed_qa_run_id:identity.task_id},{author_task_id:identity.run_id},{development_run_id:author.author_task_id}]) {
    expect((await call({...author,...change})).status).toBe(400);
  }
  const {development_run_id,...oldPin}=identity;
  for(const pin of [oldPin,{...identity,development_run_id:identity.run_id},{...identity,development_run_id:'invalid'},
    {...identity,repo:'perfectuser21/not-enrolled'},...['cecelia','zenithjoy-workspace','zenithjoy-toonflow'].map(name=>({...identity,repo:'perfectuser21/'+name}))]){
    expect((await call(pin)).status).toBe(400);
  }
});

it('Cecelia 交互式候选的独立补件请求携带真实空开发运行和冻结验收摘要', async () => {
  const { handleCodingRequest } = require('./coding-http.cjs');
  const identity = { task_id: randomUUID(), run_id: randomUUID(), request_nonce: randomUUID(),
    machine_id: primary, repo: 'perfectuser21/cecelia', pr: 41, base: 'a'.repeat(40), head: 'b'.repeat(40),
    development_run_id: null, criteria_sha256: 'c'.repeat(64) };
  const author = { ...identity, phase: 'case-author', author_task_id: randomUUID(), failed_qa_run_id: randomUUID() };
  const runner = { start: vi.fn(async () => ({ status: 'accepted' })), inspect: vi.fn(async () => ({ status: 'exited', exit_code: 78 })) };
  async function call(pin, action) {
    const response = {};
    await handleCodingRequest({ method: 'POST' }, response, { readJson: async () => pin,
      writeJson: (_, status, body) => Object.assign(response, { status, body }),
      machineId: primary, token, runner, action, qa: true, readQaBranch: async () => null });
    return response;
  }
  const started = await call(author, 'start');
  expect(started.status).toBe(202);
  expect(started.body.receipt).toMatchObject(author);
  expect(started.body.signature).toBe(createHmac('sha256', token).update(JSON.stringify(started.body.receipt)).digest('hex'));
  const inspected = await call(identity, 'inspect');
  expect(inspected.status).toBe(200);
  expect(inspected.body.receipt).toMatchObject({ ...identity, status: 'exited', exit_code: 78 });
  for (const change of [{ repo: 'perfectuser21/zenithjoy-workspace' }, { development_run_id: randomUUID() },
    { author_task_id: author.task_id }, { failed_qa_run_id: author.run_id }, { criteria_sha256: undefined }]) {
    expect((await call({ ...author, ...change }, 'start')).status).toBe(400);
  }
  expect(runner.start).toHaveBeenCalledTimes(1);
  expect(runner.inspect).toHaveBeenCalledTimes(1);
});


it('真实作者启动、退出及重启后的签名检查只传固定失败类别', async () => {
  const { createCodingRunner } = require('./coding-runner.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'author-http-outcome-'));
  const launcher = path.join(root, 'launcher');
  const source = '#!' + process.execPath + '\nprocess.stderr.write("secret-model-message"); process.stdout.write("fake-success"); process.exit(88);';
  fs.writeFileSync(launcher, source, { mode:0o700 });
  const config = { stateRoot:path.join(root,'runs'), launcher, launcherSha256:createHash('sha256').update(source).digest('hex') };
  const pin = { task_id:randomUUID(), run_id:randomUUID(), request_nonce:randomUUID(), machine_id:primary,
    repo:'perfectuser21/cecelia', pr:41, head:'b'.repeat(40), base:'a'.repeat(40), phase:'case-author',
    author_task_id:randomUUID(), failed_qa_run_id:randomUUID(), development_run_id:null, criteria_sha256:'c'.repeat(64) };
  const inspect = call => call({...pin,request_nonce:randomUUID()},token,'/coding/qa/inspect').then(r=>r.json());
  try {
    await withServer({potetoQaRunner:createCodingRunner(config)}, async call=>{
      expect((await call(pin,token,'/coding/qa/start')).status).toBe(202);
      await vi.waitFor(async()=>expect((await inspect(call)).receipt.status).toBe('exited'),{timeout:5000,interval:30});
    });
    await withServer({potetoQaRunner:createCodingRunner(config)}, async call=>{
      const {receipt,signature}=await inspect(call);
      expect(receipt).toMatchObject({exit_code:88,author_outcome:{stage:'review',category:'rejected'}});
      expect(signature).toBe(createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex'));
      expect(JSON.stringify(receipt)).not.toMatch(/secret-model-message|fake-success/);
      const stateFile=path.join(config.stateRoot,pin.task_id,pin.run_id,'state.json');
      expect(JSON.parse(fs.readFileSync(stateFile,'utf8')).author_protocol).toBe(1);
      expect(fs.readFileSync(stateFile,'utf8')).not.toMatch(/secret-model-message|fake-success/);
      for (const [state,category] of [[{author_protocol:1},'incompatible_launcher'],[{},'unclassified']]) {
        fs.writeFileSync(stateFile,JSON.stringify({...state,status:'exited',exit_code:1,signal:null}));
        expect((await inspect(call)).receipt.author_outcome).toEqual({stage:'launcher',category});
      }
      const forged=await call({...pin,author_outcome:{stage:'review',category:'rejected'}},token,'/coding/qa/inspect');
      expect(forged.status).toBe(400);
    });
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});


it('真实受保护 QA 启动程序的初始化错误经 Worker HTTP 保持为固定失败', async () => {
  const { createCodingRunner } = require('./coding-runner.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'qa-author-launch-'));
  try {
    const launcher = path.join(root,'run-poteto-qa');
    const program = require.resolve('./poteto-qa-launch.mjs');
    // The release launcher execs Node and preserves its code. This profile is deliberately absent.
    const source = '#!/bin/sh\nexec "' + process.execPath + '" "' + program + '" "' + root + '/absent-profile" "$1"\n';
    fs.writeFileSync(launcher,source,{mode:0o700});
    const runner = createCodingRunner({stateRoot:path.join(root,'runs'), launcher,
      launcherSha256:createHash('sha256').update(source).digest('hex')});
    const identity = {task_id:randomUUID(),run_id:randomUUID(),request_nonce:randomUUID(),machine_id:primary,
      repo:'perfectuser21/cecelia',pr:41,head:'b'.repeat(40),base:'a'.repeat(40),phase:'case-author',
      author_task_id:randomUUID(),failed_qa_run_id:randomUUID(),development_run_id:null,criteria_sha256:'c'.repeat(64)};
    await withServer({potetoQaRunner:runner},async call=>{
      expect((await call(identity,token,'/coding/qa/start')).status).toBe(202);
      await vi.waitFor(async()=>{
        const {receipt,signature}=await call({...identity,request_nonce:randomUUID()},token,'/coding/qa/inspect').then(r=>r.json());
        expect(receipt).toMatchObject({status:'exited',exit_code:80,author_outcome:{stage:'launcher',category:'internal_failure'}});
        expect(signature).toBe(createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex'));
        expect(JSON.stringify(receipt)).not.toContain(root);
      },{timeout:5000,interval:30});
    });
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

describe('受保护作者反馈 fd3',()=>{
  const makePin=()=>({machine_id:primary,repo:'perfectuser21/cecelia',pr:42,task_id:randomUUID(),
    author_task_id:randomUUID(),run_id:randomUUID(),failed_qa_run_id:randomUUID(),development_run_id:null,
    request_nonce:randomUUID(),phase:'case-author',criteria_sha256:'a'.repeat(64),base:'c'.repeat(40),head:'d'.repeat(40)});
  function rows(pin) {
    const parts=['task_id','author_task_id','run_id','development_run_id','failed_qa_run_id','repo','pr','base','head','criteria_sha256'];
    const binding_sha256=createHash('sha256').update(JSON.stringify(['poteto-qa-author-feedback/v1',...parts.map(k=>pin[k])])).digest('hex');
    const initial={round:0,binding_sha256,criteria_sha256:pin.criteria_sha256,criterion_sha256:'d'.repeat(64),
      proposal_sha256:'e'.repeat(64),kind:'repairable',reason:'weak_assertion'};
    return [initial,{...initial,round:1,proposal_sha256:'f'.repeat(64),kind:'approved',reason:'accepted'}];
  }
  async function execute(pin,source,expected,code,observeFirst=false,diagnostic=undefined) {
    const { createCodingRunner }=require('./coding-runner.cjs');
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'protected-author-feedback-'));
    try {
      const launcher=path.join(root,'launcher'),bytes='#!'+process.execPath+'\n'+source;
      fs.writeFileSync(launcher,bytes,{mode:0o700});
      const config={stateRoot:path.join(root,'runs'),launcher,launcherSha256:createHash('sha256').update(bytes).digest('hex')};
      const inspect=call=>call({...pin,request_nonce:randomUUID()},token,'/coding/qa/inspect').then(r=>r.json());
      await withServer({potetoQaRunner:createCodingRunner(config)},async call=>{
        expect((await call(pin,token,'/coding/qa/start')).status).toBe(202);
        if (observeFirst) {
          await vi.waitFor(async()=>{
            const {receipt,signature}=await inspect(call);
            expect(receipt).toMatchObject({status:'running',author_feedback:[expected[0]]});
            expect(signature).toBe(createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex'));
          },{timeout:6000,interval:25});
          fs.writeFileSync(path.join(config.stateRoot,pin.task_id,pin.run_id,'continue'),'');
        }
        await vi.waitFor(async()=>expect((await inspect(call)).receipt.status).toBe('exited'),{timeout:6000,interval:25});
      });
      await withServer({potetoQaRunner:createCodingRunner(config)},async call=>{
        const {receipt,signature}=await inspect(call);
        expect(signature).toBe(createHmac('sha256',token).update(JSON.stringify(receipt)).digest('hex'));
        expect(receipt.exit_code).toBe(code);
        if (code === 88) expect(receipt.author_outcome).toEqual({ stage: 'review', category: 'rejected' });
        expect(receipt.author_feedback).toEqual(expected);
        expect(receipt.author_diagnostic).toBeUndefined();
        expect(JSON.stringify(receipt)).not.toContain('SECRET_RAW_CONTENT');
      });
      const saved=fs.readFileSync(path.join(config.stateRoot,pin.task_id,pin.run_id,'state.json'),'utf8');
      expect(JSON.parse(saved).author_diagnostic).toEqual(diagnostic);
      expect(saved).not.toContain('SECRET_RAW_CONTENT');
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  }
  const write = value=>'fs.writeSync(3,'+JSON.stringify(typeof value==='string'?value:JSON.stringify(value)+'\n')+');';
  const start='const fs=require("node:fs");';
  it('首轮与修订独立事实只从专用描述符读回；模型子进程、标准输出及标准错误均无法添加事件',async()=>{
    const pin=makePin(),events=rows(pin);
    const child='for(const fd of [3,4]){try{require("fs").writeSync(fd,"SECRET_RAW_CONTENT");process.exit(1);}catch{}}';
    const producer=require.resolve('./qa-author-contract.cjs');
    const source=start+'const send=require('+JSON.stringify(producer)+').writeAuthorFeedback;'+
      'const pin=JSON.parse(fs.readFileSync(process.argv[2]));const events='+JSON.stringify(events)+';'+
      'const run=require("node:child_process").spawnSync(process.execPath,["-e",'+JSON.stringify(child)+']);if(run.status!==0)process.exit(81);'+
      'process.stderr.write("SECRET_RAW_CONTENT"); process.stdout.write("SECRET_RAW_CONTENT");send(pin,events[0]);'+
      'const timer=setInterval(()=>{if(fs.existsSync("continue")){clearInterval(timer);send(pin,events[1]);}},10);';
    await execute(pin,source,events,0,true);
  });
  it.each(['extra','wrong-pin','criteria-drift','oversized','duplicate','wrong-target','same-proposal','order','truncated','signal','early-success','first-approved'])(
    '无效、不完整或敏感的 %s 不能成为成功依据',async mode=>{
      const pin=makePin(),[first,last]=rows(pin);
      const second=mode==='duplicate'?first:mode==='wrong-target'?{...last,criterion_sha256:'c'.repeat(64)}:
        mode==='same-proposal'?{...last,proposal_sha256:first.proposal_sha256}:last;
      const lines=mode==='first-approved'?[{...last,round:0}]:mode==='extra'?[{...first,note:'SECRET_RAW_CONTENT'}]:mode==='wrong-pin'?[{...first,binding_sha256:'0'.repeat(64)}]:
        mode==='criteria-drift'?[{...first,criteria_sha256:'0'.repeat(64)}]:mode==='order'?[last]:mode==='oversized'?[first,' '.repeat(4097)]:
        mode==='truncated'?[first,'{']:mode==='signal'||mode==='early-success'?[first]:[first,second];
      const goodFirst=['oversized','duplicate','wrong-target','same-proposal','truncated','signal','early-success'].includes(mode);
      const diagnostic=mode==='signal'?undefined:{source:'supervisor',
        reason:mode==='early-success'?'feedback_exit_inconsistent':'feedback_invalid'};
      await execute(pin,start+lines.map(write).join('')+(mode==='signal'?';process.kill(process.pid,"SIGTERM");':''),
        goodFirst?[first]:undefined,mode==='signal'?null:87,false,diagnostic);
    });

  it('同一退出码及签名回执保持兼容，额外失败原因只落该运行的本地状态', async () => {
    const diagnostic={source:'launcher',role:'review',reason:'review_proposals_digest_mismatch'};
    const report=JSON.stringify(diagnostic)+'\n';
    await execute(makePin(),start+'fs.writeSync(4,'+JSON.stringify(report)+'); process.exit(87);',
      undefined,87,false,diagnostic);
    await execute(makePin(),'process.exit(87);',undefined,87);
    const rejection={source:'launcher',role:'material',reason:'material_binding_mismatch'};
    const rejectedReport=JSON.stringify(rejection)+'\n';
    const pin=makePin(), [first]=rows(pin);
    const rejected=start+write(first)+'fs.writeSync(4,'+JSON.stringify(rejectedReport)+'); process.exit(88);';
    await execute(pin,rejected,[first],88,false,rejection);
    await execute(makePin(),start+'fs.writeSync(4,'+JSON.stringify(rejectedReport)+'); process.exit(87);',undefined,87);
    await execute(makePin(),start+'fs.writeSync(4,'+JSON.stringify(report)+'); process.exit(88);',undefined,88);
    const invalid=JSON.stringify({...diagnostic,reason:'SECRET_RAW_CONTENT'})+'\n';
    await execute(makePin(),start+'fs.writeSync(4,'+JSON.stringify(invalid)+'); process.exit(87);',undefined,87);
  });
});
