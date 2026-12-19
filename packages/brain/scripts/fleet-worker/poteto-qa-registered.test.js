import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createPotetoQaProbe, selectPotetoQaManifest } from './poteto-qa-probe.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const caseDigest = item => sha256(JSON.stringify([item.id, item.argv, item.fixture_sha256]));
const TASK_ID = '95d9431c-94c5-45f1-a5c7-18a231b24b0f';
const request = criteria => ({
  repo: 'perfectuser21/cecelia', revision: 'a'.repeat(40), candidate_revision: 'a'.repeat(40),
  qa_run_id: '1c91e824-040a-43b8-ab95-cf9d3a57267f',
  task_id: TASK_ID, stdin_sha256: sha256('{"fixed":true}'), stdin: '{"fixed":true}', criteria,
});
const mapped = criterion => [{ criterion }];

function fixture(repo) {
  const code = 0;
  const command = vi.fn(async (bin, args) => {
    if (bin === '/usr/bin/git' && args[2] === 'remote') return { code, stdout: Buffer.from(`https://github.com/${repo}.git`) };
    if (args[0] === 'inspect') return { code, stdout: Buffer.from('{"Status":"exited","ExitCode":0}') };
    return { code };
  });
  const streamArchive = vi.fn(async () => ({ sourceCode: 0, code }));
  const criterion = '仓库独立用例';
  const item = { id: 'registered-case', criterion, argv: ['bash', '/poteto-qa-case'], fixture: '/etc/case.sh',
    fixture_sha256: sha256('fixture') };
  const manifest = { repo: 'perfectuser21/cecelia', image: 'sha256:' + 'a'.repeat(64), repository: '/srv/old.git',
    cases: [item], registrations: [{ repo: 'perfectuser21/cecelia', task_id: TASK_ID,
      criterion, candidate_revision: 'a'.repeat(40), case_id: item.id, case_pin: { kind: 'sha256', value: caseDigest(item) } }] };
  return { command, streamArchive, criterion, manifest };
}

describe('按受保护登记扩展独立 QA', () => {
  const repo = 'perfectuser21/zenithjoy-skills';
  const profile = { repo, base_branch: 'stable/v2', repository: '/srv/qa/skills.git',
    image: 'sha256:' + 'f'.repeat(64) };
  const profileFile = '/usr/local/etc/cecelia/poteto-qa-repositories.json';
  const directory = repositories => ({ schema_version: 'poteto-qa-repositories/v1', repositories });

  it('只按已配置的受保护清单路由，Workspace 无配置时拒绝', () => {
    const repo = 'perfectuser21/zenithjoy-workspace';
    const config = { legacyFile: '/etc/cecelia.json', workspaceFile: '/etc/workspace.json' };
    const read = vi.fn(file => file.endsWith('poteto-qa-repositories.json')
      ? { schema_version: 'poteto-qa-repositories/v1', repositories: [] }
      : { repo: file === config.workspaceFile ? repo : 'perfectuser21/cecelia' });
    expect(selectPotetoQaManifest(repo, config, read)).toEqual({ repo });
    expect(read.mock.calls).toEqual([[config.workspaceFile]]);
    expect(() => selectPotetoQaManifest(repo, { ...config, workspaceFile: undefined }, read))
      .toThrow('poteto_qa_probe_manifest_invalid');
    expect(() => selectPotetoQaManifest('untrusted/workspace', config, read))
      .toThrow('poteto_qa_probe_request_invalid');
    expect(() => selectPotetoQaManifest(repo, config, () => ({ repo: 'perfectuser21/cecelia' })))
      .toThrow('poteto_qa_probe_manifest_invalid');
  });

  it('已登记的第四仓独用 checkout 和镜像，拒绝他仓用例、不同镜像和内联用例', async () => {
    const { readRegisteredQaRepository } = await import('./poteto-qa-probe.mjs');
    const { command, streamArchive, criterion, manifest: old } = fixture(repo);
    const read = vi.fn(() => directory([profile]));
    const lookup = slug => readRegisteredQaRepository(slug, read);
    const manifest = selectPotetoQaManifest(repo, {}, read);
    expect(read.mock.calls).toEqual([[profileFile]]);
    expect(manifest).toEqual({ schema_version: 'poteto-qa-cases/v3', repo, repository: profile.repository,
      image: profile.image, registrations: [], cases: [] });
    const registration = { ...old.registrations[0], repo };
    const selected = old.cases[0];
    const loadRegistration = vi.fn(() => ({ case: selected, registration }));
    const options = { manifest, command, streamArchive, lookupRegisteredRepo: lookup, registeredFetchEnv: env => env,
      loadRegistration, readFile: () => Buffer.from('fixture') };
    const probe = createPotetoQaProbe(options);
    const input = { ...request(mapped(criterion)), repo };
    expect((await probe(input)).observations[0]).toMatchObject({ criterion, passed: true });
    expect(command.mock.calls.find(([, args]) => args[0] === 'create')[1]).toContain(profile.image);
    expect(streamArchive.mock.calls[0][0].sourceArgs).toContain(profile.repository);
    loadRegistration.mockReturnValueOnce({ case: selected, registration: old.registrations[0] });
    await expect(probe(input)).rejects.toThrow('poteto_qa_probe_registration_mismatch');
    const caseWithRuntime = { ...selected, runtime: { image: old.image, profile: 'postgres-1g' } };
    const { casePin } = await import('./poteto-qa-cases.mjs');
    loadRegistration.mockReturnValueOnce({ case: caseWithRuntime, registration: {
      ...registration, case_pin: { kind: 'sha256', value: casePin(caseWithRuntime) } } });
    await expect(probe(input)).rejects.toThrow('poteto_qa_probe_registration_mismatch');
    for (const change of [{ repository: old.repository }, { image: old.image }, { cases: old.cases }]) {
      expect(() => createPotetoQaProbe({ ...options, manifest: { ...manifest, ...change } })).toThrow('manifest_invalid');
    }
  });

  it('未知仓、重复身份或缓存、未规范化路径和分支均不能建立执行身份', async () => {
    const { readRegisteredQaRepository } = await import('./poteto-qa-probe.mjs');
    const other = { ...profile, repo: 'another/skills', repository: '/srv/qa/another.git' };
    const read = vi.fn(() => directory([profile, other]));
    expect(readRegisteredQaRepository(other.repo, read)).toEqual(other);
    expect(readRegisteredQaRepository('someone/unregistered', read)).toBeNull();
    expect(() => selectPotetoQaManifest('someone/unregistered', {}, read)).toThrow('request_invalid');
    for (const rows of [[profile, profile], [profile, { ...other, repository: profile.repository }],
      [{ ...profile, repository: '../../etc' }], [{ ...profile, base_branch: 'main..orig' }],
      [{ ...profile, repo: 'any/*' }], [{ ...profile, repo: 'perfectuser21/cecelia' }]]) {
      expect(() => readRegisteredQaRepository(repo, () => directory(rows))).toThrow('manifest_invalid');
    }
  });

  it('签发账本只请求配置仓，精确复核 PR、目标分支和双方仓身份', async () => {
    const { createPotetoQaLedger } = await import('./poteto-qa-ledger.mjs');
    const pull = { number: 7, head: { repo: { full_name: repo }, sha: 'b'.repeat(40) },
      base: { repo: { full_name: repo }, ref: profile.base_branch, sha: 'a'.repeat(40) }, state: 'open', draft: false, merged: false };
    const metadata = { full_name: repo, default_branch: profile.base_branch };
    const ref = { ref: 'refs/heads/' + profile.base_branch, object: { type: 'commit', sha: pull.base.sha } };
    const fetchFn = vi.fn(async url => ({ ok: true, json: async () => {
      if (url.pathname.endsWith('/pulls/7')) return pull;
      if (url.pathname.endsWith('/git/ref/heads/stable/v2')) return ref;
      return metadata;
    } }));
    const ledger = createPotetoQaLedger({ brainUrl: 'http://localhost', brainToken: 'test', githubToken: 'test',
      fetchFn, lookupRegisteredRepo: slug => slug === repo ? profile : null });
    expect(await ledger.readPullRequest(repo, 7)).toMatchObject({ repo, pr: 7, state: 'OPEN', base_ref: 'refs/heads/stable/v2', base: pull.base.sha, head: pull.head.sha });
    expect(fetchFn.mock.calls.map(([url]) => String(url))).toContain('https://api.github.com/repos/perfectuser21/zenithjoy-skills/pulls/7');
    pull.base.ref = 'main';
    expect(await ledger.readPullRequest(repo, 7)).toBeNull();
    pull.base.ref = profile.base_branch;
    ref.object.sha = '3'.repeat(40);
    expect(await ledger.readPullRequest(repo, 7)).toBeNull();
    ref.object.sha = pull.base.sha;
    metadata.default_branch = 'next';
    expect(await ledger.readPullRequest(repo, 7)).toBeNull();
    const reads = fetchFn.mock.calls.length;
    await expect(ledger.readPullRequest('someone/unregistered', 7)).rejects.toThrow('poteto_qa_pull_invalid');
    expect(fetchFn).toHaveBeenCalledTimes(reads);
  });
});

it('私仓 fetch 使用仅匹配本仓 HTTPS 的进程级 Git 凭据，其他仓、主机与公开执行参数均无票据', async () => {
  const { registeredQaFetchEnvironment } = await import('./poteto-qa-probe.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-private-fetch-'));
  try {
    const tokenFile = path.join(root, 'token');
    const dummy = 'test-only-local-git-credential';
    fs.writeFileSync(tokenFile, dummy, { mode: 0o600 });
    const repo = 'org/private-example';
    const env = registeredQaFetchEnvironment({ PATH: '/usr/bin:/bin', HOME: root,
      GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, repo, tokenFile);
    expect(JSON.stringify(env)).not.toContain(dummy);
    const fill = (host, resource) => spawnSync('/usr/bin/git', ['credential', 'fill'], {
      cwd: root, env, encoding: 'utf8', input: 'protocol=https\nhost=' + host + '\npath=' + resource + '\n\n',
    });
    expect(fill('github.com', repo + '.git').stdout).toContain('password=' + dummy);
    for (const [host, resource] of [['github.com', 'org/another.git'], ['github.com', repo + '.git/else'], ['example.org', repo + '.git']]) {
      const result = fill(host, resource);
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toContain(dummy);
    }
    expect(fs.readdirSync(root)).toEqual(['token']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
