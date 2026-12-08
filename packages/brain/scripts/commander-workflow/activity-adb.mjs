import net from 'node:net';
import {lstat, mkdtemp, readFile, realpath, rm, unlink} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {once} from 'node:events';

const maxRequest = 1024;
const maxResponse = 16 * 1024 * 1024;
const dumpFile = '/sdcard/window.xml';
const readServices = new Set([
  'screencap -p', "screencap '-p'",
  'cat ' + dumpFile, "cat '" + dumpFile + "'",
  'uiautomator dump ' + dumpFile, 'uiautomator dump --compressed ' + dumpFile,
  'uiautomator dump /dev/tty', 'uiautomator dump --compressed /dev/tty',
]);
function permits(operation) {
  const matched = operation.match(/^(exec|shell(?:,v2(?:,TERM=[A-Za-z0-9_-]{1,32})?,raw)?):(.+)$/);
  if (!matched) return false;
  return readServices.has(matched[2]);
}
const packet = value => Buffer.from(Buffer.byteLength(value).toString(16).padStart(4, '0') + value);

function reader(socket) {
  const source = socket[Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  async function read(length) {
    while (buffered.length < length) {
      const {done, value} = await source.next();
      if (done) throw Error('activity_adb_truncated');
      buffered = Buffer.concat([buffered, value]);
    }
    const result = buffered.subarray(0, length);
    buffered = buffered.subarray(length);
    return result;
  }
  return {
    read,
    async request() {
      const header = (await read(4)).toString('ascii');
      const length = Number.parseInt(header, 16);
      if (!/^[0-9a-f]{4}$/i.test(header) || length < 1 || length > maxRequest) throw Error('activity_adb_frame');
      const text = (await read(length)).toString('latin1');
      if (!/^[ -~]+$/.test(text)) throw Error('activity_adb_frame');
      return text;
    },
    async *remaining() {
      if (buffered.length) yield buffered;
      for (;;) {
        const {done, value} = await source.next();
        if (done) return;
        yield value;
      }
    },
  };
}

export async function openActivityAdb({socketPath, port, serial, deadlineMs, authorize}) {
  if (!path.isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 100
      || !Number.isInteger(port) || port < 1 || port > 65535
      || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(serial)
      || !Number.isSafeInteger(deadlineMs) || deadlineMs <= Date.now() || typeof authorize !== 'function')
    throw Error('activity_adb_binding');
  const dir = await lstat(path.dirname(socketPath));
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o077) throw Error('activity_adb_socket_directory');

  const clients = new Set();
  const selected = 'host:transport:' + serial;
  const nativeTransport = 'host:tport:serial:' + serial;
  const features = 'host-serial:' + serial + ':features';
  let running = false;
  let closed = false;
  const allowed = async () => !closed && Date.now() < deadlineMs && await authorize() === true;
  const reject = socket => {
    if (!socket.destroyed) socket.end(Buffer.concat([Buffer.from('FAIL'), packet('Activity ADB request denied')]));
  };
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => clients.delete(socket));
    socket.setTimeout(Math.min(120000, Math.max(1, deadlineMs - Date.now())), () => socket.destroy());
    void handle(socket).catch(() => reject(socket));
  });

  async function handle(client) {
    const input = reader(client);
    const service = await input.request();
    if (running || !await allowed() || running) return reject(client);
    if (service === 'host:version') return client.end(Buffer.concat([Buffer.from('OKAY'), packet('0029')]));
    if (![selected, nativeTransport, features].includes(service)) return reject(client);
    let operation;
    if (service === selected) {
      client.write('OKAY');
      operation = await input.request();
      if (!permits(operation)) return reject(client);
    }
    if (running || !await allowed() || running) return reject(client);
    running = true;
    let remote;
    try {
      remote = net.connect(port, '127.0.0.1');
      client.once('close', () => remote.destroy());
      remote.setTimeout(Math.min(120000, Math.max(1, deadlineMs - Date.now())), () => remote.destroy());
      await once(remote, 'connect');
      if (!await allowed()) return reject(client);
      const output = reader(remote);
      remote.write(packet(service));
      if (operation || service === nativeTransport) {
        const status = await output.read(4);
        if (status.toString() !== 'OKAY' || !await allowed()) return reject(client);
        if (service === nativeTransport) {
          const transportId = await output.read(8);
          client.write(Buffer.concat([status, transportId]));
          operation = await input.request();
          if (!permits(operation)) return reject(client);
        }
        if (!await allowed()) return reject(client);
        remote.write(packet(operation));
      }
      let received=0;
      async function* boundedResponse() {
        for await (const data of output.remaining()) {
          received+=data.length;
          if(received>maxResponse)throw Error('activity_adb_response_limit');
          yield data;
        }
      }
      await pipeline(Readable.from(boundedResponse()),client);
    } finally {
      remote?.destroy();
      running = false;
    }
  }

  server.listen(socketPath);
  await once(server, 'listening');
  const timer = setTimeout(() => { void close().catch(() => {}); }, Math.max(1, deadlineMs - Date.now()));
  timer.unref();
  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    for (const socket of clients) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    await unlink(socketPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  return {close};
}


export async function bindWorkerAdb({spec, hostTools, identity, context}) {
  if(spec.access!=='observe')throw Error('activity_adb_profile_invalid');
  const cwd=await realpath(hostTools.cwd);
  const source=await realpath(path.resolve(cwd,spec.entry));
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  if(!source.startsWith(cwd+path.sep)||digest(await readFile(source))!==hostTools.files[spec.entry])
    throw Error('activity_adb_source_unfrozen');
  const {bindActivityAdb}=await import(pathToFileURL(source).href);
  if(typeof bindActivityAdb!=='function')throw Error('activity_adb_provider_invalid');
  const {port,serial,authorize}=await bindActivityAdb({cwd,identity,context,deadlineMs:hostTools.deadline_ms,access:spec.access});
  if(typeof authorize!=='function'||await authorize()!==true)throw Error('activity_adb_lease_unverified');
  const dir=await mkdtemp(path.join(await realpath(os.tmpdir()),'cadb-'));
  const socketPath=path.join(dir,'adb.sock');
  let channel;
  try {
    channel=await openActivityAdb({socketPath,port,serial,deadlineMs:hostTools.deadline_ms,authorize});
  } catch(error) {
    await rm(dir,{recursive:true,force:true});
    throw error;
  }
  return {socketPath,serial,async close(){
    await channel.close();
    await rm(dir,{recursive:true,force:true});
  }};
}
