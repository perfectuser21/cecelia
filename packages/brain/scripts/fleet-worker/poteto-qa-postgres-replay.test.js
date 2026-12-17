import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createPotetoQaProbe } from './poteto-qa-probe.mjs';
import { replayReviewedCases } from './poteto-qa-registrar-replay.mjs';

const repo = 'perfectuser21/cecelia';
const criterion = '隔离 PostgreSQL 可执行 SQL';
const image = 'sha256:4947eb7a72f5e413ad9fa8b78af3f8a11235d3e3474b9aae348f6f45e5c7610b';
const binding = {
  repo, task_id: randomUUID(), author_run_id: randomUUID(), base: 'b'.repeat(40), head: 'a'.repeat(40),
  criteria: [criterion], proposals: [{ criterion, assertion: { kind: 'node_behavior', profile: 'postgres-1g',
    source: "require('node:child_process').execFileSync('psql',['-X','-c','SELECT 1'])" } }],
};

function replay(change) {
  const manifest = { schema_version: 'poteto-qa-cases/v3', repo, image: 'sha256:'+'c'.repeat(64),
    repository: '/var/lib/cecelia/repository/cecelia.git', cases: [{ id: 'legacy', criterion: 'legacy', argv: ['node'], fixture: '/fixture', fixture_sha256: 'c'.repeat(64) }], registrations: [] };
  return replayReviewedCases(binding, { readManifest: () => manifest, probeFactory: options => async input => {
    const exit = input.revision === binding.base ? 1 : 0;
    const probe = createPotetoQaProbe({ ...options, command: async (_, args) => {
      if (args[2] === 'remote') return { code: 0, stdout: 'https://github.com/'+repo+'.git' };
      if (args[0] === 'inspect') return { code: 0, stdout: JSON.stringify({ Status: 'exited', ExitCode: exit }) };
      if (args[0] === 'create') expect(args).toEqual(expect.arrayContaining([image, '--memory=1g', '--memory-swap=1g']));
      return { code: 0 };
    }, streamArchive: async () => ({ code: exit, sourceCode: 0 }) });
    const result = await probe(input);
    const observation = result.observations[0];
    const bytes = JSON.parse(observation.bytes);
    expect(bytes.runtime).toEqual({ profile:'postgres-1g', image, memory:'1g' });
    change?.(bytes, exit);
    observation.bytes = Buffer.from(JSON.stringify(bytes));
    return result;
  } });
}

it('登记回放在两个快照都读回固定 PostgreSQL 镜像和资源', async () => {
  expect(await replay()).toMatchObject([{ criterion, base_exit: 1, head_exit: 0 }]);
});
it.each(['image','memory','profile','missing'])('用例摘要未变也拒绝不匹配的环境证据 %s',async key => {
  for (const side of [0,1]) {
    await expect(replay((bytes, exit) => {
      if (side !== exit) return;
      if (key === 'missing') delete bytes.runtime;
      else bytes.runtime[key] = 'wrong';
    })).rejects.toThrow('qa_registrar_observation_invalid');
  }
});
