import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('预算场景提供合法的源码补丁和可解析的 JavaScript', () => {
  const fixture = fileURLToPath(new URL('./fixtures/qa-author-cli-data.cjs', import.meta.url));
  const output = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require(process.argv[1])().slice(-2)))', fixture], {
    encoding: 'utf8', env: { ...process.env, QA_CLI_FIXTURE_MODE: 'budget' },
  });
  expect(output.status, output.stderr).toBe(0);
  const files = JSON.parse(output.stdout);
  expect(files.map(file => file.filename)).toEqual(['src/late.js', 'src/heavy.js']);
  for (const file of files) {
    const [header, source, trailing] = file.patch.split('\n');
    expect(header).toBe('@@ -0,0 +1,1 @@');
    expect(source.startsWith('+export const ')).toBe(true);
    expect(trailing).toBe('');
    const syntax = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: source.slice(1), encoding: 'utf8' });
    expect(syntax.status, syntax.stderr).toBe(0);
  }
  expect(files[0].patch).toContain('export const note = "真实源码完整";');
});
