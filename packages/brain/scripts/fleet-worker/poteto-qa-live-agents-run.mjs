import fs from 'node:fs';
import { createPrivateKey } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import launcherPolicy from './coding-runner.cjs';
import { runLiveAgentsOnDocker } from './poteto-qa-live-agents-runtime.mjs';

const configRoot = '/usr/local/etc/cecelia/poteto-qa-live-agents';
const safeReason = /^poteto_qa_live_agents_[a-z_]+$/u;

function protectedSetting(name, { credential = false, limit }) {
  const file = configRoot + '/' + name;
  launcherPolicy.requireProtectedParents(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    const owner = credential ? process.getuid() : 0;
    if (!stat.isFile() || stat.uid !== owner || stat.nlink !== 1 || stat.size > limit
      || stat.mode & (credential ? 0o077 : 0o022)) throw Error('poteto_qa_live_agents_settings_unprotected');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

async function readRequest(input) {
  let raw = Buffer.alloc(0);
  for await (const chunk of input) {
    if (raw.length + chunk.length > 4096) throw Error('poteto_qa_live_agents_request_oversize');
    raw = Buffer.concat([raw, chunk]);
  }
  return JSON.parse(raw);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const request = await readRequest(process.stdin);
    const config = JSON.parse(protectedSetting('runtime.json', { limit: 32_768 }));
    if (Object.keys(config).sort().join(',') !== 'brokerImage,images,model,postgresImage'
      || !config.images || Array.isArray(config.images) || typeof config.images !== 'object'
      || !Object.keys(config.images).every(sha => /^[a-f0-9]{40}$/u.test(sha))) {
      throw Error('poteto_qa_live_agents_settings_invalid');
    }
    const reply = await runLiveAgentsOnDocker(request, {
      docker: '/opt/homebrew/bin/docker', releaseBrain: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
      model: config.model, postgresImage: config.postgresImage, brokerImage: config.brokerImage,
      imageFor: revision => Object.hasOwn(config.images, revision) ? config.images[revision] : null,
      apiKey: protectedSetting('openai-key', { credential: true, limit: 1024 }).trim(),
      signingKey: createPrivateKey(protectedSetting('private.pem', { credential: true, limit: 8192 })),
    });
    process.stdout.write(JSON.stringify(reply) + '\n');
  } catch (error) {
    process.stderr.write((safeReason.test(error?.message) ? error.message : 'poteto_qa_live_agents_runner_failed') + '\n');
    process.exitCode = 1;
  }
}
