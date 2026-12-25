import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

const logName = /^cecelia-deploy-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.log$/;
const marker = /^RELEASE_STAGE ([a-f0-9]{40}) (build|us_import|snapshot|switch) (running|passed|failed|skipped|us_capacity|mac_capacity|candidate_capacity|archive) (-|sha256:[a-f0-9]{64}) (-|[a-f0-9-]{36})$/;

export async function deployStages(root, name) {
  if (typeof name !== 'string' || !logName.test(name)) return;
  let file;
  try {
    file = await open(join(root, 'logs', name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile()) return;
    const buffer = Buffer.alloc(Math.min(stat.size, 256 * 1024));
    const {bytesRead} = await file.read(buffer, 0, buffer.length, stat.size - buffer.length);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    const stages = {};
    let target_sha, candidate_image_id, deployment_id;
    for (const line of lines.slice(stat.size > buffer.length ? 1 : 0, -1)) {
      const match = marker.exec(line);
      if (!match) continue;
      const [, sha, phase, result, image, deployment] = match;
      if (target_sha && target_sha !== sha) return;
      target_sha = sha;
      if (deployment_id && deployment !== deployment_id) return;
      if (deployment !== '-') deployment_id = deployment;
      if (candidate_image_id && image !== '-' && image !== candidate_image_id) return;
      if (stages[phase] !== 'archive') stages[phase] = result;
      if (image !== '-') candidate_image_id = image;
    }
    if (target_sha) return {log: name, target_sha, stages, candidate_image_id, deployment_id};
  } catch { return; }
  finally { await file?.close().catch(() => {}); }
}
