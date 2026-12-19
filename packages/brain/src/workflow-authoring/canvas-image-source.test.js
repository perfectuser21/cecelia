import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import * as source from './fixed-git-source.js';

const repo = 'perfectuser21/zenithjoy-toonflow';
const image = {
  revision: 'd099d780ad5c0fe76b54cc63a5ddf0034090d7a8',
  tree: 'd8c1c71fb5b94ec228b13dea92426d0973c149b2',
};
const batch = {
  revision: '4c6075e767188fd7f3031ec3a5f253ce7849127c',
  tree: 'f55557123a662f6bbc7f881a74ee388f77ecb07d',
};
const fixture = name => readFileSync(new URL(`./fixtures/canvas-image-source/${name}.txt`, import.meta.url));
const item6 = {
  item: 6,
  path: 'packages/nodes/imageNode/src/imageInpaint.ts',
  sha: '514d39e6389d1a568b7515346aab6d5a27af54bb',
  bytes: fixture('item6'),
};
const item8 = {
  item: 8,
  path: 'packages/nodes/imageNode/src/index.vue',
  sha: '55d8d055fa9f7e39113c691d09e551bc4a60ae14',
  bytes: fixture('item8'),
};
const request = ({ item, path } = item6) => ({
  protocol: 'canvas-image-source-v1', repo, revision: image.revision, item, path,
});
const invalidSource = { code: 'definition_source_invalid', status: 422 };

function gitApi({ revision, tree } = image, files = [item6, item8]) {
  const baseUrl = `https://api.github.com/repos/${repo}/git/`;
  const commit = { sha: revision, tree: { sha: tree } };
  const treeDocument = {
    sha: tree,
    truncated: false,
    tree: files.map(({ path, sha, bytes }) => ({ path, sha, type: 'blob', mode: '100644', size: bytes.length })),
  };
  const blobs = new Map(files.map(({ sha, bytes }) => [
    sha, { sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') },
  ]));
  const gitObject = url => {
    if (url === `${baseUrl}commits/${revision}`) return commit;
    if (url === `${baseUrl}trees/${treeDocument.sha}?recursive=1`) return treeDocument;
    const blobPrefix = `${baseUrl}blobs/`;
    if (url.startsWith(blobPrefix)) return blobs.get(url.slice(blobPrefix.length));
  };
  const fetchFn = vi.fn(async url => {
    const object = gitObject(url);
    return object ? Response.json(object) : new Response(null, { status: 404 });
  });
  return { commit, treeDocument, blobs, options: { fetchFn, resolveToken: vi.fn(async () => 'fixture-token') } };
}

describe('图片固定 Git 来源', () => {
  it.each([item6, item8])('读取第$item项的实际 Git blob，并原样返回字节', async file => {
    const { options } = gitApi();
    expect(source.readCanvasImageGitFile).toBeTypeOf('function');
    const bytes = await source.readCanvasImageGitFile(request(file), options);
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes).toEqual(file.bytes);
  });

  it.each([
    ['旧协议', { protocol: 'canvas-batch-source-v1' }],
    ['错误仓库', { repo: 'perfectuser21/cecelia' }],
    ['旧提交', { revision: batch.revision }],
    ['错误项', { item: 7 }],
    ['字符串项', { item: '6' }],
    ['第8项路径用在第6项', { path: item8.path }],
    ['第6项路径用在第8项', { item: 8 }],
    ['相似路径', { path: `./${item6.path}` }],
    ['未知字段', { version: 2 }],
    ['自带策略', { policy: {} }],
    ['自带 tree', { tree: image.tree }],
    ['符号字段', { [Symbol('extra')]: true }],
  ])('在凭据解析前拒绝%s', async (_case, fields) => {
    const { options } = gitApi();
    await expect(source.readCanvasImageGitFile({ ...request(), ...fields }, options)).rejects.toMatchObject(invalidSource);
    expect(options.resolveToken).not.toHaveBeenCalled();
    expect(options.fetchFn).not.toHaveBeenCalled();
  });

  it('拒绝从原型继承的请求身份', async () => {
    const { options } = gitApi();
    await expect(source.readCanvasImageGitFile(Object.create(request()), options)).rejects.toMatchObject(invalidSource);
    expect(options.resolveToken).not.toHaveBeenCalled();
  });

  it('拒绝包含同一文件的其他 tree', async () => {
    const { commit, treeDocument, options } = gitApi();
    commit.tree.sha = treeDocument.sha = 'a'.repeat(40);
    await expect(source.readCanvasImageGitFile(request(), options)).rejects.toMatchObject(invalidSource);
  });

  it('外部 Git 会话的旧缓存无法替代图片 tree 校验', async () => {
    const identity = { repo, revision: image.revision, tree: 'a'.repeat(40) };
    const { options } = gitApi(identity);
    const cachedOptions = { ...options, gitSession: source.createFixedGitReadSession() };
    const version = {
      identity,
      policy: {
        blobs: {
          [item6.path]: {
            blob_sha: item6.sha,
            sha256: 'f9d8ee2f303f22b43649887cc2240ce235f199c8de968c26cf4528737bc1d76c',
          },
        },
      },
    };
    await expect(source.readCanvasBatchGitFile(item6.path, cachedOptions, version)).resolves.toEqual(item6.bytes);
    await expect(source.readCanvasImageGitFile(request(), cachedOptions)).rejects.toMatchObject(invalidSource);
  });

  it('拒绝 tree 响应身份不符', async () => {
    const { treeDocument, options } = gitApi();
    const fetchTree = options.fetchFn;
    options.fetchFn = async (url, init) => url.includes('/trees/')
      ? Response.json({ ...treeDocument, sha: 'a'.repeat(40) })
      : fetchTree(url, init);
    await expect(source.readCanvasImageGitFile(request(), options)).rejects.toMatchObject(invalidSource);
  });

  it('拒绝路径在 tree 中指向另一份完整 blob', async () => {
    const { treeDocument, options } = gitApi();
    treeDocument.tree[0].sha = item8.sha;
    treeDocument.tree[0].size = item8.bytes.length;
    await expect(source.readCanvasImageGitFile(request(), options)).rejects.toMatchObject(invalidSource);
  });

  it('拒绝 blob 响应身份不符', async () => {
    const { blobs, options } = gitApi();
    blobs.get(item6.sha).sha = item8.sha;
    await expect(source.readCanvasImageGitFile(request(), options)).rejects.toMatchObject(invalidSource);
  });

  it('拒绝大小未变但内容被篡改的 blob', async () => {
    const { blobs, options } = gitApi();
    const tampered = Buffer.from(item6.bytes);
    tampered[0] ^= 1;
    blobs.get(item6.sha).content = tampered.toString('base64');
    await expect(source.readCanvasImageGitFile(request(), options)).rejects.toMatchObject(invalidSource);
  });

  it('拒绝指向固定 blob 的符号链接条目', async () => {
    const { treeDocument, options } = gitApi();
    treeDocument.tree[0].mode = '120000';
    await expect(source.readCanvasImageGitFile(request(), options)).rejects.toMatchObject(invalidSource);
  });

  it('拒绝通过选项读取不存在的固定文件', async () => {
    const { options } = gitApi(image, [item8]);
    await expect(source.readCanvasImageGitFile(request(), { ...options, allowMissing: true })).rejects.toMatchObject(invalidSource);
  });

  it('在读取前响应取消信号与已过期截止时间', async () => {
    const { options } = gitApi();
    const cancelled = { code: 'readiness_deadline_exceeded', status: 503 };
    await expect(source.readCanvasImageGitFile(request(), { ...options, signal: AbortSignal.abort() })).rejects.toMatchObject(cancelled);
    await expect(source.readCanvasImageGitFile(request(), { ...options, deadline: 0 })).rejects.toMatchObject(cancelled);
    expect(options.resolveToken).not.toHaveBeenCalled();
  });

  it('通用固定来源仍拒绝 Toonflow 且无需解析凭据', async () => {
    const { options } = gitApi();
    expect(() => source.validateGitSource(request())).toThrow(expect.objectContaining(invalidSource));
    await expect(source.readFixedGitFile(request(), options)).rejects.toMatchObject(invalidSource);
    expect(options.resolveToken).not.toHaveBeenCalled();
  });

  it('批量混剪入口仍返回其原有固定文件，并拒绝两项图片路径', async () => {
    const batchFile = {
      path: 'packages/nodes/mashupNode/tsconfig.json',
      sha: '3d960fb70beea0c9aead4b940f027009b41b0a90',
      bytes: fixture('batch-tsconfig'),
    };
    const { options } = gitApi(batch, [batchFile]);
    await expect(source.readCanvasBatchGitFile(batchFile.path, options)).resolves.toEqual(batchFile.bytes);
    for (const file of [item6, item8]) {
      await expect(source.readCanvasBatchGitFile(file.path, options)).rejects.toMatchObject({
        code: 'canvas_source_path_unregistered',
      });
    }
  });
});
