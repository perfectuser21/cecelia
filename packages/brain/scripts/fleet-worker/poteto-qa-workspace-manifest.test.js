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
