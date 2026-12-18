import {execFileSync} from 'node:child_process';
import {TextDecoder} from 'node:util';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const maxBytes = 2 * 1024 * 1024;
export const origins = new Set([
  'https://github.com/perfectuser21/zenithjoy-skills',
  'https://github.com/perfectuser21/zenithjoy-skills.git',
  'git@github.com:perfectuser21/zenithjoy-skills',
  'git@github.com:perfectuser21/zenithjoy-skills.git',
  'ssh://git@github.com/perfectuser21/zenithjoy-skills',
  'ssh://git@github.com/perfectuser21/zenithjoy-skills.git',
]);
export const fail = message => { throw new Error(message); };
export const utf8 = bytes => {
  const value = decoder.decode(bytes);
  if (!Buffer.from(value).equals(bytes)) fail('Git 对象包含无效 UTF-8');
  return value;
};

export function git(repo, args, limit = 4 * 1024 * 1024) {
  // No inherited Git configuration, transport, replacement objects, lazy fetch or external helpers.
  const env = { PATH: process.env.PATH, HOME: '/dev/null', LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '',
    GIT_OPTIONAL_LOCKS: '0' };
  try {
    return execFileSync('git', ['-C', repo, '-c', 'protocol.allow=never', ...args],
      { env, encoding: 'buffer', maxBuffer: limit, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    fail('本地 Git 校验或对象读取失败');
  }
}
