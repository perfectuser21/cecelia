import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';

test('仓库根不再链接到退役技能，现役交叉引用可校验', () => {
  if (lstatSync('skills', { throwIfNoEntry: false })?.isSymbolicLink()) {
    assert.ok(existsSync('skills'), '根目录 skills 链接失效');
  }
  execFileSync('bash', ['scripts/__tests__/cross-ref-registry-validate.test.sh']);
});

test('宿主写入 Issue 时发送内部凭据，缺少凭据时收到拒绝', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.statusCode = req.headers.authorization === 'Bearer fixture' ? 201 : 401;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());

  const submit = token => promisify(execFile)(process.execPath,
    ['scripts/notion-create-issue.js', '--title', '鉴权回归', '--sub-area', 'brain'], {
      env: {
        BRAIN_URL: `http://127.0.0.1:${server.address().port}`,
        CECELIA_INTERNAL_TOKEN: token,
        CECELIA_INTERNAL_ENV_FILE: '/dev/null',
      },
    });
  await submit('fixture');
  await assert.rejects(submit(''), /Brain API 错误 401/);
  assert.deepEqual(requests, [
    ['POST', '/api/brain/issues', 'Bearer fixture'],
    ['POST', '/api/brain/issues', undefined],
  ]);
});
