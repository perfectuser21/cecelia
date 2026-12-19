import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { authorMissingCases } from './poteto-qa-author.mjs';
import { replayReviewedCases } from './poteto-qa-registrar-replay.mjs';
import { readCaseAuthorQaManifest } from './poteto-qa-probe.mjs';
import { fixture } from './qa-authored-delivery-fixture.js';

afterEach(() => vi.restoreAllMocks());

function releaseManifest(repo, mode = 0o100640) {
  const file = fileURLToPath(new URL('../../../../probe/workspace-cases.json', import.meta.url));
  const resolved = '/workspace-cases.json';
  const manifest = {schema_version:'poteto-qa-cases/v3', repo, repository:'/qa/workspace',
    image:'sha256:'+'c'.repeat(64), cases:[], registrations:[]};
  const {realpathSync, statSync, readFileSync} = fs;
  vi.spyOn(fs, 'realpathSync').mockImplementation((name,...args) => name === file ? resolved : realpathSync(name,...args));
  vi.spyOn(fs, 'statSync').mockImplementation((name,...args) => name === resolved ? {uid:0,mode} : statSync(name,...args));
  vi.spyOn(fs, 'readFileSync').mockImplementation((name,...args) => name === resolved ? JSON.stringify(manifest) : readFileSync(name,...args));
  return manifest;
}

it('Workspace 作者与登记重放默认从发行包读取同一份清单', async () => {
  const {pin, options, execute, criterion} = fixture({headed:true,workspace:true,noPending:true});
  const expected = releaseManifest(pin.repo);
  delete options.lookupRepo;
  await expect(authorMissingCases(pin, options)).resolves.toMatchObject({status:'registered'});
  const binding = JSON.parse(Buffer.from(options.register.mock.calls[0][0].body, 'base64url'));
  const results = await replayReviewedCases(binding, {probeFactory:({manifest, loadRegistration}) => async input => {
    expect(manifest).toEqual(expected);
    const item = loadRegistration({repo:pin.repo,task_id:pin.task_id,candidate_revision:pin.head,criterion});
    const bytes = Buffer.from(JSON.stringify({revision:input.revision,fixture_sha256:item.case.fixture_sha256,
      case_id:item.case.id,task_input_sha256:input.stdin_sha256,exit_code:execute(item.case.fixtureBytes,input.revision)}));
    return {...input, observations:[{criterion, case_pin:item.registration.case_pin, bytes}]};
  }});
  expect(results).toMatchObject([{criterion,base_exit:1,head_exit:0}]);
});

it.each([['perfectuser21/cecelia',0o100640,'manifest_invalid'],
  ['perfectuser21/zenithjoy-workspace',0o100660,'profile_unprotected']])('拒绝错误仓库或可写的清单 %s', (repo,mode,error) => {
  releaseManifest(repo,mode);
  expect(() => readCaseAuthorQaManifest('perfectuser21/zenithjoy-workspace')).toThrow(error);
});

it.each([['base','ready'],['head','draft']])('Workspace %s 快照改变导致重放不再基线红候选绿时没有登记',async (revision,state)=>{
  const {pin,options,root}=fixture({headed:true,workspace:true,noPending:true});
  fs.writeFileSync(root+'/'+pin[revision]+'/config.json',JSON.stringify({state}));
  await expect(authorMissingCases(pin,options)).rejects.toThrow('replay_failed');
  expect(options.register).toHaveBeenCalledOnce();
  expect(fs.readdirSync(root+'/registry')).toEqual([]);
});

it.each(['错误父任务','原分支变化','基线变化','提交变化','签名损坏'])('Workspace 复核后%s，登记前拒绝',async problem=>{
  const {pin,options,root,child,pull}=fixture({headed:true,workspace:true,noPending:true});
  const register=options.register;
  let registration;
  options.register=async envelope=>{
    if(problem==='错误父任务')child.parent_task_id=child.id;
    if(problem==='原分支变化')pull.head_ref='cp-other';
    if(problem==='基线变化')pull.base='e'.repeat(40);
    if(problem==='提交变化')pull.head='f'.repeat(40);
    if(problem==='签名损坏')envelope={...envelope,body:envelope.body+'A'};
    registration=register(envelope);
    return registration;
  };
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:91});
  expect(register).toHaveBeenCalledOnce();
  await expect(registration).rejects.toThrow(problem==='签名损坏'?'review_invalid':'authority_changed');
  expect(fs.readdirSync(root+'/registry')).toEqual([]);
});

it('Workspace 作者和复核使用同一会话时禁止登记',async()=>{
  const {pin,options}=fixture({headed:true,workspace:true,noPending:true});
  const run=options.runJudge;
  let authorId;
  options.runJudge=async(...args)=>{
    const result=await run(...args);
    const id=JSON.parse(result.stdout.split('\n')[0]).thread_id;
    authorId??=id;
    return {...result,stdout:result.stdout.replace(id,authorId)};
  };
  await expect(authorMissingCases(pin,options)).rejects.toMatchObject({authorExitCode:87});
  expect(run).toHaveBeenCalledTimes(2);
  expect(options.register).not.toHaveBeenCalled();
});
