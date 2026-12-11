import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import launcherPolicy from './coding-runner.cjs';
import { createIsolatedProbe, createLiveAgentsRunner, launchPotetoQa } from './poteto-qa-launch.mjs';

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

describe('Poteto QA protected launcher', () => {
  it('preserves an allowlisted protected-probe failure reason', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-qa-launch-'));
    roots.push(root);
    fs.chmodSync(root, 0o700);
    const launcher = path.join(root, 'probe.sh');
    fs.writeFileSync(launcher, '#!/bin/sh\ncat >/dev/null\nprintf %s\\n poteto_qa_probe_revision_sync_failed >&2\nexit 1\n', { mode: 0o700 });
    const policy = {
      loadCodingLauncher: () => ({ launcher, launcherSha256: 'fixture', launcherUid: process.getuid() }),
      verifiedLauncher: () => {},
    };

    await expect(createIsolatedProbe('fixture-profile', policy)({ criterion: 'fixture' }))
      .rejects.toThrow('poteto_qa_probe_revision_sync_failed');
  });
});

it('作者阶段只打开专用复核私钥，不能打开最终验收签发私钥', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-review-key-'));
  roots.push(root);
  const fixture=(name, value)=>{
    const file=path.join(root,name);
    fs.writeFileSync(file,value,{mode:0o600});
    return file;
  };
  const finalKey=path.join(root,'final-key'), reviewKey='/usr/local/etc/cecelia/poteto-qa-case-review-key.pem';
  const profile=fixture('profile',JSON.stringify({brain_token_file:fixture('brain','b'),
    github_token_file:fixture('git','g'),signing_key_file:finalKey,case_review_key_file:finalKey}));
  const opened=[];
  const open=fs.openSync;
  const spy=vi.spyOn(fs,'openSync').mockImplementation((file,...args)=>{
    opened.push(file);
    if (file===reviewKey) throw Error('隔离夹具读到专用钥匙');
    return open(file,...args);
  });
  const policy=vi.spyOn(launcherPolicy,'requireProtectedParents').mockImplementation(()=>{});
  try {
    await expect(launchPotetoQa({phase:'case-author'},profile)).rejects.toThrow('隔离夹具读到专用钥匙');
    expect(opened).toContain(reviewKey);
    expect(opened).not.toContain(finalKey);
  } finally {spy.mockRestore(); policy.mockRestore();}
});

it('联网探针仅接收固定发布的签名信封形状', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-live-probe-'));
  roots.push(root);
  const launcher = path.join(root, 'probe.sh');
  const result = { challengeDigest: 'd'.repeat(64), envelope: { body: 'test', signature: 'test' } };
  const write = value => fs.writeFileSync(launcher,
    "#!/bin/sh\ncat >/dev/null\nprintf '%s' '" + JSON.stringify(value) + "'\n", { mode: 0o700 });
  const policy = {
    loadCodingLauncher: vi.fn(() => ({ launcher, launcherSha256: 'fixture', launcherUid: process.getuid() })),
    verifiedLauncher: vi.fn(),
  };
  write(result);
  const run = createLiveAgentsRunner('fixture-profile', policy);
  await expect(run({ context: {} })).resolves.toEqual(result);
  expect(policy.loadCodingLauncher).toHaveBeenCalledWith('fixture-profile', { requireRelease: true });
  expect(policy.verifiedLauncher).toHaveBeenCalledOnce();
  write({ ...result, observations: [] });
  await expect(run({ context: {} })).rejects.toThrow('poteto_qa_probe_unconfirmed');
});
