import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';
import { codingReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import * as probe from './poteto-qa-probe.mjs';
import * as author from './poteto-qa-author.mjs';
import * as qaLedger from './poteto-qa-ledger.mjs';
import * as qaCodex from './poteto-qa-codex.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import launcherPolicy from './coding-runner.cjs';
import { createIsolatedProbe, launchPotetoQa } from './poteto-qa-launch.mjs';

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
    github_token_file:fixture('git','g'),brain_url:'http://localhost:5221/api/brain',signing_key_file:finalKey,case_review_key_file:finalKey}));
  const opened=[];
  const open=fs.openSync;
  const spy=vi.spyOn(fs,'openSync').mockImplementation((file,...args)=>{
    opened.push(file);
    if (file===reviewKey) throw Error('隔离夹具读到专用钥匙');
    return open(file,...args);
  });
  const policy=vi.spyOn(launcherPolicy,'requireProtectedParents').mockImplementation(()=>{});
  const judge=vi.spyOn(qaCodex,'createReadOnlyQaSession').mockReturnValue(async () => {});
  try {
    await expect(launchPotetoQa({phase:'case-author'},profile)).rejects.toThrow('隔离夹具读到专用钥匙');
    expect(opened).toContain(reviewKey);
    expect(opened).not.toContain(finalKey);
  } finally {judge.mockRestore(); spy.mockRestore(); policy.mockRestore();}
});


it.each([
  ['perfectuser21/cecelia', [], null, true],
  ['perfectuser21/cecelia', [], undefined],
  ['perfectuser21/zenithjoy-workspace', [], null],
  ['perfectuser21/zenithjoy-workspace', ['原仓合后核验'], undefined],
])('候选与用例作者的真实启动入口使用同一分期边界 %s', async (repo, expected, development_run_id, ordinary = false) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-qa-stage-launch-'));
  roots.push(root);
  const fixture = (name, value) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, value, { mode: 0o600 });
    return file;
  };
  const criterion = '原仓合后核验';
  const key = fixture('key', generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const profile = fixture('profile', JSON.stringify({
    brain_token_file: fixture('brain', 'fixture'), github_token_file: fixture('git', 'fixture'),
    signing_key_file: key, after_merge: [criterion],
  }));
  const open = fs.openSync;
  const readKey = vi.spyOn(fs, 'openSync').mockImplementation((file, ...args) =>
    open(file === '/usr/local/etc/cecelia/poteto-qa-case-review-key.pem' ? key : file, ...args));
  const validateParents = vi.spyOn(launcherPolicy, 'requireProtectedParents').mockImplementation(() => {});
  const loadProbe = vi.spyOn(launcherPolicy, 'loadCodingLauncher').mockReturnValue({ launcher: '/fixture' });
  const readLedger = vi.spyOn(qaLedger, 'createPotetoQaLedger').mockReturnValue({
    readTask: async () => ({ result: {
      coding_pathway_stage_verification: { pending_criteria: ordinary ? [] : [criterion] },
      coding_pathway_selection: { ...codingReceipt('fixture').coding_pathway_selection, acceptance: [criterion] },
    } }),
  });
  const image = 'sha256:' + '7'.repeat(64);
  const manifest = vi.spyOn(probe, 'readCaseAuthorQaManifest').mockReturnValue({ repo, image });
  const runIssuer = vi.spyOn(qaLedger, 'runManagedPotetoQa').mockResolvedValue(undefined);
  const runAuthor = vi.spyOn(author, 'authorMissingCases').mockResolvedValue(undefined);
  const judge = vi.spyOn(qaCodex, 'createReadOnlyQaSession').mockReturnValue(async () => {});
  try {
    const pin = { repo, development_run_id, ...(development_run_id === null && { criteria_sha256: 'a'.repeat(64) }) };
    await launchPotetoQa(pin, profile);
    if (ordinary) {
      expect(runIssuer.mock.calls[0][1].runSession).toEqual(expect.any(Function));
      expect(runIssuer.mock.calls[0][1]).not.toHaveProperty("directCli");
      expect(manifest).not.toHaveBeenCalled();
      await expect(launchPotetoQa({ ...pin, phase: 'case-author' }, profile)).rejects.toThrow('phase_invalid');
      expect(runAuthor).not.toHaveBeenCalled();
      expect(judge).not.toHaveBeenCalled();
      return;
    }
    await launchPotetoQa({ ...pin, phase: 'case-author' }, profile);
    for (const entry of [runIssuer, runAuthor]) {
      expect(entry.mock.calls[0][1].readStageApproval).toEqual(expected.length ? undefined : expect.any(Function));
    }
    expect(runIssuer.mock.calls[0][0].afterMerge).toEqual(expected);
    expect(JSON.parse(runIssuer.mock.calls[0][0].stdin).after_merge).toEqual(expected);
    expect(runAuthor.mock.calls[0][1].afterMerge).toEqual(expected);
  } finally {
    for (const spy of [manifest, judge, runAuthor, runIssuer, readLedger, loadProbe, validateParents, readKey]) spy.mockRestore();
  }
});

it('正式 CLI 在无待验项时向 Git 请求基线和候选，不因循环依赖停在签发前', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-direct-cli-'));
  roots.push(cwd);
  fs.chmodSync(cwd, 0o700);
  const local = name => fileURLToPath(new URL(name, import.meta.url));
  const run = spawnSync(process.execPath, ['--import', local('./fixtures/qa-direct-cli-preload.mjs'),
    local('./poteto-qa-launch.mjs'), 'profile', 'pin'], {
    cwd, env: { HOME: cwd, PATH: process.env.PATH }, encoding: 'utf8', timeout: 8000,
  });
  expect(run.stdout, '退出码 ' + run.status + ' ' + run.stderr).toBe(JSON.stringify([
    'https://github.com/perfectuser21/cecelia.git', 'b'.repeat(40), 'a'.repeat(40),
  ]));
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('poteto_qa_not_verified');
});

it('受保护启动器只为交互验收的已知错误返回专用非零状态', async () => {
  const { qaFailureExitCode } = await import('./poteto-qa-launch.mjs');
  const pin = { repo: 'perfectuser21/cecelia', development_run_id: null, criteria_sha256: 'a'.repeat(64) };
  for (const [reason, code] of [['direct_qa_failed', 101], ['poteto_qa_codex_process_failed', 102],
    ['direct_qa_evidence_mismatch', 103], ['direct_qa_candidate_changed', 104], ['private details', 1],
    ['poteto_qa_probe_coverage_missing', 78]]) {
    expect(qaFailureExitCode(pin, Error(reason))).toBe(code);
  }
  for (const override of [{ repo: 'other' }, { development_run_id: 'worker' }, { phase: 'post-merge' }]) {
    expect(qaFailureExitCode({ ...pin, ...override }, Error('direct_qa_failed'))).toBe(1);
  }
});
