import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const maxPngBytes = 4 * 1024 * 1024;
export const pngSignature = Buffer.from([137,80,78,71,13,10,26,10]);
const component = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$/;
const reject = () => { throw Error('host_tool_image_invalid'); };

export function registeredImageContent(binding,response) {
  const ref = response.output['result.image_ref'];
  if (!binding.registered_only || !binding.response_paths.includes('result.image_ref')
      || response.exit_code !== 0 || ref === undefined) return [];
  if (Date.now() >= binding.deadline_ms) throw Error('host_tool_deadline');
  const run = binding.identity.run_id;
  const activity = binding.activity_key;
  if (typeof ref?.path !== 'string' || typeof run !== 'string' || !component.test(run)
      || ref.mime_type !== 'image/png' || !/^[0-9a-f]{64}$/.test(ref.sha256)) reject();
  const parts = ref.path.split('/');
  if (parts.length < 4 || parts.some(part => !component.test(part))
      || parts[0] !== 'registered-evidence' || parts[1] !== run || parts[2] !== activity) reject();
  const file = path.join(binding.cwd,...parts);
  let fd;
  try {
    let directory = binding.cwd;
    for (const name of parts.slice(0,-1)) {
      directory = path.join(directory,name);
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) reject();
    }
    if (fs.realpathSync(file) !== file) reject();
    fd = fs.openSync(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()
        || (stat.mode & 0o077) !== 0 || stat.size < 8 || stat.size > maxPngBytes) reject();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd,bytes,offset,bytes.length-offset,offset);
      if (!read) reject();
      offset += read;
    }
    const current = fs.lstatSync(file);
    if (Date.now() >= binding.deadline_ms || fs.realpathSync(file) !== file || current.dev !== stat.dev || current.ino !== stat.ino
        || current.nlink !== 1 || current.size !== bytes.length || current.ctimeMs !== stat.ctimeMs
        || !bytes.subarray(0,8).equals(pngSignature) || createHash('sha256').update(bytes).digest('hex') !== ref.sha256) reject();
    return [{type:'image',mimeType:'image/png',data:bytes.toString('base64')}];
  } catch { reject(); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
