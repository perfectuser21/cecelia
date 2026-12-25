import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const bridge = fileURLToPath(new URL('../../scripts/codex-bridge/codex-account-usage.cjs', import.meta.url));

it.each([
  ['team1,team2,team3,team4,team5', ['team1']],
  ['team5', []],
  ['team6', []],
])('旧桥只探测原授权与现役的交集 %s', (configured, expected) => {
  const output = execFileSync(process.execPath, ['-e', `
    const { ACCOUNTS } = require(process.argv[1]);
    process.stdout.write(JSON.stringify(ACCOUNTS));
  `, bridge], { env: { BRIDGE_ACCOUNTS: configured } });
  expect(JSON.parse(output.toString())).toEqual(expected);
});
