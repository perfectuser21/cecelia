import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fail, IMAGE, UUID } from './policy.mjs';
import { createRuntime } from './runtime.mjs';
import { outermostReleaseLockHolder } from './release-owner.mjs';
import { releaseEvidence } from './release-evidence.mjs';
import { restoreCapacity, validRequest } from './release-capacity.mjs';

const shell = 'set -euo pipefail; source /root/cecelia/scripts/lib/brain-candidate-docker.sh; ';
const env = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin', ENV_REGION: 'us', BRAIN_CANDIDATE_DOCKER_HOST: 'ssh://administrator@100.71.151.105' };
function probe(script, args) {
  return execFileSync('/bin/bash', ['-c', shell + script, '_', ...args], {
    env, timeout: 300000, encoding: 'utf8', maxBuffer: 4096, stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
}

function candidateTag(image, request) {
  const file = `/root/cecelia/logs/brain-candidate-${request.deployment_id}.json`;
  if (realpathSync(file) !== file) throw fail('INVALID_CANDIDATE_PATH');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600
        || stat.size > 1024 * 1024) throw fail('INVALID_CANDIDATE_FILE');
    const ticket = JSON.parse(readFileSync(fd, 'utf8'));
    const prefix = `cecelia-brain:candidate-${request.git_sha}-`;
    if (ticket.schema !== 1 || ticket.delete_attempted || ticket.sha !== request.git_sha || ticket.image !== image
        || !ticket.tag.startsWith(prefix) || !UUID.test(ticket.tag.slice(prefix.length))) throw fail('INVALID_CANDIDATE_TICKET');
    return ticket.tag;
  } finally { closeSync(fd); }
}

function measureBudget(image, request) {
  let bytes;
  return () => {
    if (bytes === undefined) {
      bytes = image ? probe(`
        [[ "$(candidate_docker image inspect --format '{{.Id}}' "$3")" == "$1" ]]
        candidate_verify_image candidate_docker "$1" "$2"
        candidate_import_bytes "$1"
      `, [image, request.git_sha, candidateTag(image, request)]) : '0';
      if (image && !/^[1-9]\d*$/.test(bytes)) throw fail('IMPORT_BUDGET_UNKNOWN');
    }
    const sample = probe('brain_us_disk_sample "$1" || [[ "$?" == 75 ]]', [bytes]);
    const match = /^\[release\] us_available_bytes=(\d+) required_bytes=(\d+) shortfall_bytes=(\d+)$/.exec(sample);
    if (!match) throw fail('DISK_SAMPLE_UNKNOWN');
    process.stdout.write(sample + '\n');
    return { available_bytes: Number(match[1]), required_bytes: Number(match[2]), shortfall_bytes: Number(match[3]) };
  };
}

function archive(image) {
  const response = execFileSync('/usr/bin/ssh', [
    '-F', '/dev/null', '-T', '-o', 'UpdateHostKeys=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
    'root@172.17.0.1', '/usr/bin/python3 -I /root/cecelia/scripts/brain-image-retention/archive.py',
  ], { input: JSON.stringify(image) + '\n', env, timeout: 600000, encoding: 'utf8', maxBuffer: 4096,
    stdio: ['pipe', 'pipe', 'inherit'] });
  return JSON.parse(response);
}

try {
  const [deployment_id, version, git_sha, image] = process.argv.slice(2);
  const request = { deployment_id, version, git_sha };
  if (process.argv.length !== 6 || !validRequest(request) || (image && !IMAGE.test(image))
      || !outermostReleaseLockHolder()) throw fail('RELEASE_OWNER_UNKNOWN');
  process.env = { ...env };
  const runtime = await createRuntime({ executable: '/usr/bin/docker' });
  if (!runtime) throw fail('HOST_CONFIG_MISSING');
  await restoreCapacity({ ...runtime, inFlight: image, evidence: releaseEvidence('/root/cecelia'), request,
    owner: outermostReleaseLockHolder, measure: measureBudget(image, request), archive });
} catch (error) {
  process.stderr.write(`${error.code || 'RELEASE_ARCHIVE_UNCONFIRMED'}\n`);
  process.exitCode = 1;
}
