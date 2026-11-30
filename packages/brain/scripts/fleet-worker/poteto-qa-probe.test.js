import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createPotetoQaProbe } from './poteto-qa-probe.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const request = criteria => ({
  repo: 'perfectuser21/cecelia', revision: 'a'.repeat(40), qa_run_id: '1c91e824-040a-43b8-ab95-cf9d3a57267f',
  qa_actor: 'codex:team6-independent-qa', stdin_sha256: sha256('{"fixed":true}'), stdin: '{"fixed":true}', criteria,
});

function fixture() {
  const calls = [];
  const command = vi.fn(async (bin, args, options = {}) => {
    calls.push([bin, args, options]);
    if (bin === '/usr/bin/git') return { code: 0, stdout: Buffer.from('git archive') };
    if (args[0] === 'create') return { code: 0, stdout: Buffer.from('container-id\n') };
    if (args[0] === 'cp') return { code: 0, stdout: Buffer.alloc(0) };
    if (args[0] === 'start') return { code: 0, stdout: Buffer.from('ok\n') };
    if (args[0] === 'inspect') return { code: 0, stdout: Buffer.from('0\n') };
    if (args[0] === 'rm') return { code: 0, stdout: Buffer.alloc(0) };
    throw new Error('unexpected command');
  });
  const criterion = '蓝绿公钥经环境文件逐字节传入 green';
  const manifest = {
    schema_version: 'poteto-qa-cases/v1', repo: 'perfectuser21/cecelia',
    repository: '/var/lib/cecelia/repository/cecelia.git',
    image: `sha256:${'c'.repeat(64)}`,
    cases: [{ criterion, argv: ['bash', '/poteto-qa-case'],
      fixture: '/usr/local/libexec/cecelia/poteto-qa-fixtures/bluegreen-public-key.test.sh',
      fixture_sha256: sha256('fixture') }],
  };
  return { calls, command, criterion, manifest };
}

describe('Poteto 受保护隔离证据探针', () => {
  it('从固定用例运行同一 revision，返回真实退出、观察、摘要和请求绑定', async () => {
    const { calls, command, criterion, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, readFile: () => Buffer.from('fixture') });
    const result = await probe(request([criterion]));

    expect(result).toMatchObject({
      repo: 'perfectuser21/cecelia', revision: 'a'.repeat(40),
      qa_run_id: '1c91e824-040a-43b8-ab95-cf9d3a57267f', stdin_sha256: sha256('{"fixed":true}'),
      observations: [{ criterion, passed: true, observation: 'exit=0' }],
    });
    expect(result.observations[0].bytes).toEqual(expect.any(Buffer));
    const create = calls.find(([, args]) => args[0] === 'create')[1];
    for (const flag of ['--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=65534:65534', '--pull=never']) expect(create).toContain(flag);
    expect(create.some(value => value.startsWith('--mount'))).toBe(false);
    expect(create.some(value => /TOKEN|KEY|DOCKER_HOST/.test(value))).toBe(false);
    expect(command).toHaveBeenCalledWith('/usr/bin/git',
      ['--git-dir', manifest.repository, 'archive', '--format=tar', request([]).revision], expect.any(Object));
  });

  it.each([
    ['候选自报用例', ['candidate supplied']],
    ['无验收用例', []],
  ])('%s 时拒绝执行', async (_label, criteria) => {
    const { command, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, readFile: () => Buffer.from('fixture') });
    await expect(probe(request(criteria))).rejects.toThrow('poteto_qa_probe_criteria_untrusted');
    expect(command).not.toHaveBeenCalled();
  });

  it('fixture 被替换时在创建容器前拒绝', async () => {
    const { command, criterion, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, readFile: () => Buffer.from('changed') });
    await expect(probe(request([criterion]))).rejects.toThrow('poteto_qa_probe_fixture_changed');
    expect(command).not.toHaveBeenCalled();
  });

  it.each([
    ['错 SHA', value => ({ ...value, revision: 'not-a-sha' })],
    ['错输入', value => ({ ...value, stdin_sha256: '0'.repeat(64) })],
    ['额外字段', value => ({ ...value, command: 'candidate supplied' })],
  ])('%s 时拒绝', async (_label, change) => {
    const { command, criterion, manifest } = fixture();
    const probe = createPotetoQaProbe({ manifest, command, readFile: () => Buffer.from('fixture') });
    await expect(probe(change(request([criterion])))).rejects.toThrow(/poteto_qa_probe_/);
    expect(command).not.toHaveBeenCalled();
  });
});
