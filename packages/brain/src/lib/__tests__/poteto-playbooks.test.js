import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { investigationRevision } from '../coding-investigation-contract.js';
import { isPotetoPlaybook } from '../poteto-playbooks.js';

it('离线重建固定原稿的 playbooks Git 目录对象，逐项核实登记范围', () => {
  const [revision, ...entries] = readFileSync(new URL('../poteto-playbooks.tree', import.meta.url), 'utf8').trimEnd().split('\n');
  expect(revision).toBe(investigationRevision);
  const body = Buffer.concat(entries.flatMap(entry => {
    const [mode, type, oid, file] = entry.split(/[ \t]/);
    expect(type).toBe('blob');
    expect(isPotetoPlaybook(file.replace(/\.md$/, ''))).toBe(true);
    return [Buffer.from(mode + ' ' + file + '\0'), Buffer.from(oid, 'hex')];
  }));
  // git rev-parse "$revision:pstack/skills/poteto-mode/playbooks"
  expect(createHash('sha1').update('tree ' + body.length + '\0').update(body).digest('hex'))
    .toBe('830476a0a0616249ab6a9c250f72e29f2ed06c26');
});
