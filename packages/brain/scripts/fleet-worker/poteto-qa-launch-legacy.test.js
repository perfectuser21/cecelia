import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { codingStageReceipt, withLegacySelectionFields } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import { createPotetoQaLedger, runManagedPotetoQa } from './poteto-qa-ledger.mjs';
import { launchPotetoQa } from './poteto-qa-launch.mjs';

vi.mock('./coding-runner.cjs', () => ({
  default: { requireProtectedParents: () => {}, loadCodingLauncher: () => ({ launcher: '/fixture/probe' }) },
}));
vi.mock('./poteto-qa-ledger.mjs', () => ({ createPotetoQaLedger: vi.fn(), runManagedPotetoQa: vi.fn() }));

it.each(['modern', 'legacy', 'conflict'].flatMap(layout => [[layout, true], [layout, false]]))(
  'QA 启动器按原 DoD 启动验收（%s，分期受保护=%s）', async (layout, scoped) => {
  vi.resetAllMocks();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-qa-launch-'));
  try {
    const write = (name, value) => {
      const target = path.join(directory, name);
      fs.writeFileSync(target, value, { mode: 0o600 });
      return target;
    };
    const { privateKey } = generateKeyPairSync('ed25519');
    const pin = { task_id: 'test-task', repo: scoped ? 'perfectuser21/cecelia' : 'perfectuser21/zenithjoy-workspace', pr: 41 };
    const result = codingStageReceipt(pin.task_id);
    const { acceptance, intent } = result.coding_pathway_selection;
    if (layout !== 'modern') withLegacySelectionFields(result, layout === 'conflict');
    if (layout === 'conflict') result.coding_pathway_selection.play = 'feature';
    const before = structuredClone(result);
    const readTask = vi.fn().mockResolvedValue({ result });
    vi.mocked(createPotetoQaLedger).mockReturnValue({ readTask });
    const profile = write('profile.json', JSON.stringify({
      brain_url: 'http://localhost:1234',
      brain_token_file: write('brain-token', 'fixture'),
      github_token_file: write('github-token', 'fixture'),
      signing_key_file: write('signing-key.pem', privateKey.export({ type: 'pkcs8', format: 'pem' })),
      after_merge: [acceptance[1], '无关验收'],
    }));

    if (layout === 'conflict') {
      await expect(launchPotetoQa(pin, profile)).rejects.toThrow('poteto_qa_selection_invalid');
      expect(runManagedPotetoQa).not.toHaveBeenCalled();
    } else {
      await expect(launchPotetoQa(pin, profile)).resolves.toEqual({ status: 'recorded', ...pin });
      const afterMerge = scoped ? [] : [acceptance[1]];
      expect(runManagedPotetoQa).toHaveBeenCalledWith({
        pin, stdin: JSON.stringify({ intent, acceptance, after_merge: afterMerge }),
        afterMerge, formatStageInput: expect.any(Function),
      }, expect.any(Object));
    }
    expect(readTask).toHaveBeenCalledWith(pin.task_id);
    expect(result).toEqual(before);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
