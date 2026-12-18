import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('已退役的 OpenClaw Mac 服务不能重新引入', () => {
  for (const path of [
    'scripts/ops/openclaw-process-guard.sh',
    'scripts/ops/openclaw-xai-token-sync.sh',
    'scripts/ops/com.cecelia.openclaw-process-guard.plist',
    'scripts/ops/service-acceptance/openclaw_process_guard.test.sh',
    'scripts/ops/service-acceptance/openclaw_xai_token_sync.test.sh',
  ]) {
    assert.equal(existsSync(resolve(root, path)), false, `${path} 已退役`);
  }
});
