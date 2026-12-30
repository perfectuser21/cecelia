import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { readCentralArtifact } from '../central-workflow-artifact.js';

const repo = 'perfectuser21/zenithjoy-skills';
const revision = 'b'.repeat(40);
const api = `https://api.github.com/repos/${repo}/actions`;
const download = 'https://productionresultssa32.blob.core.windows.net/results/bundle.zip?sig=test';
const source = { repo, revision };
const body = 'throw Error("禁止运行包内容")';
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const component = { kind: 'code', ...source, path: 'scripts/review.mjs', digest: digest(body) };
const manifest = {
  schema: 'workflow-foundation-bundle/v1', ...source, workflows: [{ key: 'review' }],
  components: [{ kind: 'repo', ...source }, component],
};
const bundle = ['review/bundle.json', JSON.stringify(manifest)];
const script = [`review/${repo}/${revision}/${component.path}`, body];

function archive(entries) {
  return execFileSync('python3', ['-I', '-S', '-c', `
import io, json, sys, warnings, zipfile
warnings.simplefilter("ignore", UserWarning)
out = io.BytesIO()
with zipfile.ZipFile(out, "w") as z:
    for path, value, *attributes in json.load(sys.stdin):
        entry = zipfile.ZipInfo(path)
        if attributes: entry.external_attr = attributes[0] << 16
        z.writestr(entry, value, compress_type=zipfile.ZIP_DEFLATED)
sys.stdout.buffer.write(out.getvalue())
`], { input: JSON.stringify(entries) });
}
const zip = archive([bundle, script]);

function fixture(bytes = zip) {
  const repository = { id: 17, full_name: repo };
  const run = {
    id: 12, repository, head_repository: repository, event: 'push', head_branch: 'main',
    head_sha: revision, path: '.github/workflows/lint-skills.yml', status: 'completed', conclusion: 'success',
  };
  const artifact = {
    id: 19, name: `workflow-bundles-${revision}`, size_in_bytes: bytes.length, expired: false,
    digest: digest(bytes), expires_at: new Date(Date.now() + 60000).toISOString(),
    workflow_run: { id: 12, head_sha: revision, head_branch: 'main', repository_id: 17, head_repository_id: 17 },
  };
  const data = { run, artifact, location: download, artifacts: [artifact], runs: [run] };
  const fetchFn = vi.fn(async url => {
    if (url.startsWith(api + '/workflows/lint-skills.yml/runs?')) {
      return Response.json({ total_count: data.runs.length, workflow_runs: data.runs });
    }
    if (url.startsWith(api + '/runs/12/artifacts?')) {
      return Response.json({ total_count: data.artifacts.length, artifacts: data.artifacts });
    }
    if (url === api + '/artifacts/19/zip') return Response.redirect(data.location, 302);
    return new Response(bytes);
  });
  return { data, options: { fetchFn, resolveToken: vi.fn(async () => 'test-token') } };
}

it('仅向中央仓固定 API 发凭据，按官方摘要读取终态包，保留原始文件字节', async () => {
  const { options } = fixture();
  const files = await readCentralArtifact(revision, options);
  expect(files).toEqual(new Map([bundle, script].map(([path, value]) => [path, Buffer.from(value)])));
  const calls = options.fetchFn.mock.calls;
  expect(calls).toHaveLength(4);
  for (const [url, init] of calls.slice(0, -1)) {
    expect(url.startsWith(api + '/')).toBe(true);
    expect(init.headers.Authorization).toBe('Bearer test-token');
    expect(init.redirect).toBe(url.endsWith('/zip') ? 'manual' : 'error');
  }
  const [url, init] = calls.at(-1);
  expect(url).toBe(download);
  expect(new Headers(init.headers).has('Authorization')).toBe(false);
  expect(init.redirect).toBe('error');
});

it('拒绝非完整提交、取消和超时，均不获取凭据', async () => {
  const { options } = fixture();
  for (const invalid of ['main', revision.slice(0, 7), [revision]]) {
    await expect(readCentralArtifact(invalid, options)).rejects.toMatchObject({ code: 'CENTRAL_ARTIFACT_REVISION' });
  }
  for (const budget of [{ signal: AbortSignal.abort() }, { deadline: Date.now() - 1 }]) {
    await expect(readCentralArtifact(revision, { ...options, ...budget })).rejects.toMatchObject({ code: 'CENTRAL_ARTIFACT_DEADLINE' });
  }
  expect(options.resolveToken).not.toHaveBeenCalled();
});

it('拒绝来源、运行身份和包身份不匹配、过期、重复及超限，均不下载', async () => {
  for (const mutate of [
    f => f.run.repository = { full_name: 'fork/skills' }, f => f.run.head_repository = { full_name: 'fork/skills' },
    f => f.run.path = 'other.yml', f => f.run.event = 'pull_request', f => f.run.head_branch = 'dev',
    f => f.run.head_sha = 'a'.repeat(40), f => f.run.conclusion = 'failure', f => f.run.status = 'queued',
    f => f.runs.push(f.run), f => f.artifacts.push(f.artifact), f => f.artifact.name = 'other',
    f => f.artifact.workflow_run.id++, f => f.artifact.workflow_run.head_repository_id++,
    f => f.artifact.expired = true, f => f.artifact.expires_at = '2000-01-01T00:00:00Z',
    f => f.artifact.size_in_bytes = 17 * 1024 * 1024, f => delete f.artifact.digest,
  ]) {
    const { data, options } = fixture();
    mutate(data);
    await expect(readCentralArtifact(revision, options)).rejects.toMatchObject({ code: expect.stringMatching(/^CENTRAL_ARTIFACT_/) });
    expect(options.fetchFn.mock.calls.some(([url]) => url.endsWith('/zip'))).toBe(false);
  }
});

it.each(['http://productionresultssa32.blob.core.windows.net', 'https://attacker.invalid',
  'https://user@productionresultssa32.blob.core.windows.net', 'https://x.actions.githubusercontent.com.evil.test',
  'https://productionresultssa32.blob.core.windows.net:123'])('拒绝不可信下载地址 %s', async location => {
  const { data, options } = fixture();
  data.location = location;
  await expect(readCentralArtifact(revision, options)).rejects.toMatchObject({ code: 'CENTRAL_ARTIFACT_REDIRECT' });
  expect(options.fetchFn.mock.calls).toHaveLength(3);
});

it('拒绝与 GitHub 公布值不符的 ZIP 摘要和字节数', async () => {
  for (const change of [{ digest: digest('other') }, { size_in_bytes: zip.length - 1 }]) {
    const { data, options } = fixture();
    Object.assign(data.artifact, change);
    await expect(readCentralArtifact(revision, options)).rejects.toMatchObject({ code: 'CENTRAL_ARTIFACT_BYTES' });
  }
});

it('拒绝穿越、软链接、重复、未声明、缺件和解压超限的有效 ZIP', async () => {
  const traversal = { ...component, path: '../outside' };
  for (const entries of [
    [[bundle[0], JSON.stringify({ ...manifest, components: [manifest.components[0], traversal] })],
      [`review/${repo}/${revision}/../outside`, body]],
    [bundle, script, ['../outside', 'x']], [bundle, [...script, 0o120777]], [bundle, script, script],
    [bundle, script, [script[0] + '.extra', 'x']], [bundle], [script], [bundle, [script[0], 'changed']],
    [bundle, [script[0], 'x'.repeat(5 * 1024 * 1024)]],
  ]) {
    await expect(readCentralArtifact(revision, fixture(archive(entries)).options))
      .rejects.toMatchObject({ code: 'CENTRAL_ARTIFACT_ZIP' });
  }
});

it('拒绝压缩区越界、少报解压长度及本地文件名与中央目录不符的 ZIP', async () => {
  const central = zip.indexOf(Buffer.from('504b0102', 'hex'));
  for (const mutate of [
    bytes => bytes.writeUInt32LE(0xffffffff, central + 20),
    bytes => bytes.writeUInt32LE(0x7fffffff, central + 20),
    bytes => bytes.writeUInt32LE(1, central + 24),
    bytes => bytes.writeUInt8(0, 30),
  ]) {
    const bytes = Buffer.from(zip);
    mutate(bytes);
    await expect(readCentralArtifact(revision, fixture(bytes).options))
      .rejects.toMatchObject({ code: 'CENTRAL_ARTIFACT_ZIP' });
  }
});
