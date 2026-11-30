'use strict';

const { execFile } = require('node:child_process');
const { loadCodingLauncher, verifiedLauncher } = require('./coding-runner.cjs');

function createPotetoQaWorker({ profile, admission }) {
  if (!profile) return null;
  const launcher = loadCodingLauncher(profile);
  if (!launcher) return null;
  let running = false;
  return async pin => {
    admission.assertCanLaunch();
    if (running) throw Object.assign(new Error('coding_qa_busy'), { statusCode: 429 });
    running = true;
    try {
      return await admission.track(async () => {
        verifiedLauncher(launcher.launcher, launcher.launcherSha256, launcher.launcherUid);
        return new Promise((resolve, reject) => {
          const child = execFile(launcher.launcher, [], {
            env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
            timeout: 600000, killSignal: 'SIGKILL', maxBuffer: 16384,
          }, (error, stdout) => {
            if (error) return reject(new Error('coding_qa_launcher_failed'));
            try {
              const result = JSON.parse(stdout);
              resolve(result.status === 'recorded' && Object.entries(pin).every(([field, value]) => result[field] === value));
            } catch { resolve(false); }
          });
          child.stdin.once('error', () => reject(new Error('coding_qa_launcher_input_failed')));
          child.stdin.end(JSON.stringify(pin));
        });
      });
    } finally { running = false; }
  };
}

module.exports = { createPotetoQaWorker };
