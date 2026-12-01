import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createIsolatedProbe } from './poteto-qa-launch.mjs';

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

describe('Poteto QA protected launcher', () => {
  it('preserves an allowlisted protected-probe failure reason', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-qa-launch-'));
    roots.push(root);
    fs.chmodSync(root, 0o700);
    const launcher = path.join(root, 'probe.sh');
    fs.writeFileSync(launcher, '#!/bin/sh\ncat >/dev/null\nprintf %s\\n poteto_qa_probe_revision_sync_failed >&2\nexit 1\n', { mode: 0o700 });
    const policy = {
      loadCodingLauncher: () => ({ launcher, launcherSha256: 'fixture', launcherUid: process.getuid() }),
      verifiedLauncher: () => {},
    };

    await expect(createIsolatedProbe('fixture-profile', policy)({ criterion: 'fixture' }))
      .rejects.toThrow('poteto_qa_probe_revision_sync_failed');
  });
});
