import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('宿主巡检仅检查现役 Codex 账号', () => {
  const script = fileURLToPath(new URL('../../scripts/cron/credentials-health-check.sh', import.meta.url));
  const output = execFileSync('bash', [script], {
    env: { PATH: process.env.PATH, HOME: '/dev/null', NOTEBOOKLM_BIN: '/usr/bin/true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const { credentials } = JSON.parse(output);
  expect(Object.keys(credentials).filter(key => /^(codex|claude)_/.test(key)))
    .toEqual(['codex_team1', 'codex_team6']);
});
