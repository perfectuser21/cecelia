import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('启动前要求匹配且受信的失败阻断 Hook', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'coding-hook-preflight-')));
  try {
    const hook = join(root, 'coding-model-policy.cjs');
    writeFileSync(hook, readFileSync(fileURLToPath(new URL('./coding-model-policy.cjs', import.meta.url))));
    const matcher = '^(Agent|spawn_agent|collaborationspawn_agent)$';
    const command = `${process.execPath} ${hook}`;
    const config = { hooks: { PreToolUse: [{ matcher, hooks: [{ type: 'command', command, onFailure: 'block' }] }] } };
    writeFileSync(join(root, 'hooks.json'), JSON.stringify(config));
    const cli = join(root, 'codex');
    writeFileSync(cli, `#!${process.execPath}\nconst rl=require('node:readline').createInterface({input:process.stdin});\nrl.on('line',line=>{const q=JSON.parse(line);console.log(JSON.stringify(q.id===1?{id:1,result:{}}:{id:2,result:{data:[{hooks:[{eventName:'preToolUse',source:'user',sourcePath:${JSON.stringify(join(root,'hooks.json'))},matcher:${JSON.stringify(matcher)},handlerType:'command',enabled:true,async:false,trustStatus:process.env.TEST_TRUST,command:${JSON.stringify(command)}}]}]}}));});\n`, { mode: 0o700 });
    const runner = readFileSync(fileURLToPath(new URL('../codex-bridge/coding-skill.sh', import.meta.url)), 'utf8');
    const start = runner.indexOf('require_managed_model_hook() {');
    const end = runner.indexOf('\nprepare_coding_skill() (', start);
    let fn = runner.slice(start, end);
    fn = fn.replace(/const match = .*\.exec\(candidates\[0\]\.command\);/, `const match = candidates[0].command === ${JSON.stringify(command)} ? [null, ${JSON.stringify(hook)}] : null;`)
      .replace('stat.uid !== 0 || stat.mode & 0o022', '![0, process.getuid()].includes(stat.uid)');
    const harness = join(root, 'check-hook.sh');
    writeFileSync(harness, `${fn}\nrequire_managed_model_hook\n`);
    const run = trust => spawnSync('/bin/bash', [harness], {
      env: { ...process.env, CODEX_BIN: cli, CODEX_HOME: root, PROJECT_ROOT: root, TEST_TRUST: trust }, encoding: 'utf8', timeout: 15000,
    });
    expect(run('trusted').status).toBe(0);
    expect(run('untrusted').status).toBe(1);
    config.hooks.PreToolUse[0].hooks[0].onFailure = 'ignore';
    writeFileSync(join(root, 'hooks.json'), JSON.stringify(config));
    expect(run('trusted').status).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
