import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { nodeBehaviorArgv, postgresBehaviorArgv } from './poteto-qa-node-runtime.mjs';

it('PG15 先启动隔离套接字并建库，再按普通 Node 入口保留用例退出码；启动失败不可算业务失败', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pg-'));
  try {
    const argv = postgresBehaviorArgv();
    expect(argv.slice(4,6)).toEqual(['/usr/lib/postgresql/15/bin', '/workspace']);
    expect(argv.slice(6)).toEqual(nodeBehaviorArgv());
    // 替换镜像的工具目录和快照路径，执行原始启动逻辑，不访问本机服务。
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    for (const name of ['initdb', 'pg_ctl', 'createdb']) {
      fs.writeFileSync(path.join(bin,name), '#!/bin/sh\necho "' + name + ' $*" >> "$LOG"\n[ "$FAIL" != "' + name + '" ]\n', {mode:0o700});
    }
    const fixture = path.join(root, 'case');
    fs.writeFileSync(fixture, `
      const { PGHOST, PGPORT, PGDATABASE, PGUSER } = process.env;
      console.log([PGHOST, PGPORT, PGDATABASE, PGUSER].join(':'));
      process.exitCode = Number(process.env.RESULT);
    `);
    const [cmd,...args] = argv.map(item => item === '/usr/lib/postgresql/15/bin' ? bin :
      item === '/workspace' ? root : item === '/tmp/poteto-qa-case' ? fixture : item);
    const log = path.join(root,'log');
    const run = (FAIL, RESULT) => spawnSync(cmd, args, {encoding:'utf8',
      env:{PATH:process.env.PATH, LOG:log, FAIL, RESULT:String(RESULT)}});
    for (const result of [0,1,125]) {
      const child = run('', result);
      expect(child.status).toBe(result);
      expect(child.stdout.trim()).toBe('/tmp:5432:cecelia_scratch:fixture');
    }
    const calls = fs.readFileSync(log,'utf8').trim().split('\n');
    expect(calls.map(line => line.split(' ')[0])).toEqual(Array(3).fill(['initdb','pg_ctl','createdb']).flat());
    expect(calls[1]).toContain("-k /tmp -h ''");
    expect(calls[2]).toContain('cecelia_scratch');
    expect(new Set(calls.filter(line=>line.startsWith('initdb '))).size).toBe(3);
    for (const failure of ['initdb','pg_ctl','createdb']) {
      const child = run(failure, 0);
      expect(child.status).toBe(125);
      expect(child.stdout).toBe('');
    }
  } finally { fs.rmSync(root, {recursive:true, force:true}); }
});
