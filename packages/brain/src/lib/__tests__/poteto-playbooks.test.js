import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { investigationRevision } from '../coding-investigation-contract.js';
import { currentRelease, pinnedRelease, isPotetoPlaybook } from '../poteto-playbooks.js';

it('离线重建固定原稿的 playbooks Git 目录对象，逐项核实登记范围', () => {
  expect(currentRelease.revision).toBe(investigationRevision);
  expect(pinnedRelease(investigationRevision)).toBe(currentRelease);
  expect(pinnedRelease('HEAD')).toBeUndefined();
  expect(isPotetoPlaybook('constructor')).toBe(false);
  const body = Buffer.concat(Object.entries(currentRelease.playbooks).flatMap(([play, oid]) => {
    expect(isPotetoPlaybook(play)).toBe(true);
    return [Buffer.from('100644 ' + play + '.md\0'), Buffer.from(oid, 'hex')];
  }));
  expect(createHash('sha1').update('tree ' + body.length + '\0').update(body).digest('hex'))
    .toBe(currentRelease.playbooks_tree);
});
