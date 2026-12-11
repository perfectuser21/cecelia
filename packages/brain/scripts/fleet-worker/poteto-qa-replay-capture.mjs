import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const envelopeFile = 'envelope.json';
const temporaryName = /^\.pending-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const envelopeToken = /^[a-zA-Z0-9_-]+$/u;
const maxBodyBytes = 320000;
const maxRecordBytes = maxBodyBytes + 512;
const maxRetentionMs = 24 * 60 * 60 * 1000;

function inspectDirectory(directory, { ownerUid = 0, protect }) {
  if (typeof protect !== 'function' || !path.isAbsolute(directory) || path.normalize(directory) !== directory) {
    throw Error('qa_registrar_capture_untrusted');
  }
  protect(directory);
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.uid !== ownerUid || (stat.mode & 0o777) !== 0o700)) {
    throw Error('qa_registrar_capture_untrusted');
  }
  return stat;
}

function inspectFile(stat, ownerUid, maxLinks = 1) {
  if (!stat.isFile() || stat.uid !== ownerUid || (stat.mode & 0o777) !== 0o600 || stat.nlink > maxLinks
    || stat.size > maxRecordBytes) throw Error('qa_registrar_capture_untrusted');
}

function validEnvelope(envelope) {
  return envelope && typeof envelope === 'object' && !Array.isArray(envelope)
    && Object.keys(envelope).sort().join(',') === 'body,signature'
    && typeof envelope.body === 'string' && envelope.body.length <= maxBodyBytes && envelopeToken.test(envelope.body)
    && typeof envelope.signature === 'string' && envelope.signature.length === 86 && envelopeToken.test(envelope.signature);
}

function readCapture(file, ownerUid) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  inspectFile(stat, ownerUid);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    inspectFile(fs.fstatSync(fd), ownerUid);
    let value;
    try { value = JSON.parse(fs.readFileSync(fd, 'utf8')); }
    catch { throw Error('qa_registrar_capture_invalid'); }
    if (!value || Object.keys(value).sort().join(',') !== 'envelope,expires_at'
      || !Number.isSafeInteger(value.expires_at) || !validEnvelope(value.envelope)) {
      throw Error('qa_registrar_capture_invalid');
    }
    return value;
  } finally { fs.closeSync(fd); }
}

export function purgeReplayEnvelope(directory, options) {
  if (!inspectDirectory(directory, options)) return false;
  const names = fs.readdirSync(directory);
  for (const name of names) {
    if (name !== envelopeFile && (name.length !== 45 || !temporaryName.test(name))) {
      throw Error('qa_registrar_capture_untrusted');
    }
    inspectFile(fs.lstatSync(path.join(directory, name)), options.ownerUid ?? 0, 2);
  }
  for (const name of names) fs.unlinkSync(path.join(directory, name));
  fs.rmdirSync(directory);
  return true;
}

export function openReplayCapture(directory, { ownerUid = 0, protect, now = Date.now }) {
  const options = { ownerUid, protect };
  const file = path.join(directory, envelopeFile);
  let timer;
  let captured = false;
  let closed = false;
  const purge = () => purgeReplayEnvelope(directory, options);
  const expire = () => {
    try { purge(); } catch { /* Explicit cleanup reports protected path errors. */ }
  };
  const schedule = expiresAt => {
    const remaining = Math.min(maxRetentionMs, expiresAt - now());
    if (remaining <= 0) { purge(); return; }
    timer = setTimeout(expire, remaining);
    timer.unref();
  };

  if (inspectDirectory(directory, options)) {
    const previous = readCapture(file, ownerUid);
    if (previous) {
      captured = true;
      schedule(previous.expires_at);
    } else {
      purge(); // A restart can leave a private staging file without a final record.
    }
  }

  return {
    capture(envelope, expiresAt) {
      const current = now();
      if (!validEnvelope(envelope) || !Number.isSafeInteger(expiresAt) || expiresAt <= current
        || expiresAt - current > maxRetentionMs) throw Error('qa_registrar_capture_invalid');
      if (captured || closed) return false;
      if (!inspectDirectory(directory, options)) fs.mkdirSync(directory, { mode: 0o700 });
      inspectDirectory(directory, options);
      const bytes = JSON.stringify({ expires_at: expiresAt, envelope }) + '\n';
      const temporary = path.join(directory, '.pending-' + randomUUID());
      const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT
        | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        try { fs.linkSync(temporary, file); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const existing = readCapture(file, ownerUid);
          if (!existing) throw Error('qa_registrar_capture_invalid');
          captured = true;
          schedule(existing.expires_at);
          return false;
        }
        captured = true;
        schedule(expiresAt);
        return true;
      } finally {
        fs.closeSync(fd);
        fs.unlinkSync(temporary);
      }
    },
    close() { closed = true; clearTimeout(timer); },
    purge,
  };
}
