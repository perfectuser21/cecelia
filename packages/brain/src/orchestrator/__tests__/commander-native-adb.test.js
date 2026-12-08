import net from 'node:net';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {promisify} from 'node:util';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, expect, test} from 'vitest';
import {openActivityAdb} from '../../../scripts/commander-workflow/activity-adb.mjs';

const frame = text => Buffer.from(Buffer.byteLength(text).toString(16).padStart(4, '0') + text);
const listeners = [];
function shellV2(channel, data) {
  const header=Buffer.alloc(5);
  header[0]=channel;
  header.writeUInt32LE(data.length,1);
  return Buffer.concat([header,data]);
}
afterEach(async () => {
  for (const close of listeners.splice(0).reverse()) await close();
});

async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'activity-adb-'));
  listeners.push(() => rm(dir, {recursive: true, force: true}));
  const device = 'test-device';
  const seen = [];
  const upstream = net.createServer(socket => {
    let pending = Buffer.alloc(0);
    socket.on('data', bytes => {
      pending = Buffer.concat([pending, bytes]);
      while (pending.length >= 4) {
        const size = parseInt(pending.subarray(0, 4).toString(), 16);
        if (pending.length < size + 4) return;
        const service = pending.subarray(4, size + 4).toString();
        pending = pending.subarray(size + 4);
        seen.push(service);
        if (service.startsWith('host:transport:')) socket.write('OKAY');
        else if (service === 'host:tport:serial:test-device') socket.write(Buffer.concat([Buffer.from('OKAY'), Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])]));
        else if(service === 'host-serial:test-device:features') socket.end(Buffer.concat([Buffer.from('OKAY'),frame('shell_v2')]));
        else if(service.includes(':uiautomator dump /dev/tty')){
          socket.end(Buffer.concat([Buffer.from('OKAY'),shellV2(1,Buffer.from('<hierarchy/>')),shellV2(3,Buffer.from([0]))]));
        }else socket.end('OKAY<fixture/>');
      }
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  listeners.push(() => new Promise(resolve => upstream.close(resolve)));
  let valid = true;
  const socketPath = path.join(dir, 'adb.sock');
  const channel = await openActivityAdb({
    socketPath, port: upstream.address().port, serial: device,
    deadlineMs: Date.now() + 15000, authorize: async () => valid,
  });
  listeners.push(() => channel.close());
  function request(...services) {
    return new Promise((resolve, reject) => {
      const client = net.connect(socketPath);
      const chunks = [];
      client.on('connect', () => client.write(Buffer.concat(services.map(frame))));
      client.on('data', chunk => chunks.push(chunk));
      client.on('error', reject);
      client.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
  }
  return {request, seen, socketPath, revoke: () => { valid = false; }};
}

test('原生 ADB 会话只把已锁设备上的单步操作交给真实上游', async () => {
  const f = await fixture();
  expect(await f.request('host:transport:test-device', 'exec:screencap -p')).toBe('OKAYOKAY<fixture/>');
  expect(f.seen).toEqual(['host:transport:test-device', 'exec:screencap -p']);
});

test('错设备、服务器管理指令和撤销租约均不转发', async () => {
  const f = await fixture();
  expect(await f.request('host:transport:other-device')).toMatch(/^FAIL/);
  expect(await f.request('host:kill')).toMatch(/^FAIL/);
  expect(await f.request('host:transport:test-device', 'shell:input tap 10 20; input tap 30 40')).toMatch(/^OKAYFAIL/);
  f.revoke();
  expect(await f.request('host:transport:test-device', 'shell:input tap 10 20')).toMatch(/^FAIL/);
  expect(f.seen).toEqual([]);
});

const nativeAdb = '/opt/homebrew/bin/adb';
const callAdb=(socketPath,args)=>promisify(execFile)(nativeAdb,['-s','test-device',...args],{
  env:{...process.env,TERM:'dumb',ADB_SERVER_SOCKET:'localfilesystem:'+socketPath},timeout:3000,
});
test.skipIf(!existsSync(nativeAdb))('原装 ADB CLI 通过受控端点读取控件树',async()=>{
  const f=await fixture();
  const {stdout}=await callAdb(f.socketPath,['shell','uiautomator','dump','/dev/tty']);
  expect(stdout).toBe('<hierarchy/>');
  expect(f.seen).toEqual(['host-serial:test-device:features','host:tport:serial:test-device','shell,v2,TERM=dumb,raw:uiautomator dump /dev/tty']);
});

test.skipIf(!existsSync(nativeAdb))('原装 ADB CLI 可以读取同一受控设备截图', async () => {
  const f = await fixture();
  const {stdout}=await callAdb(f.socketPath,['exec-out','screencap','-p']);
  expect(stdout).toBe('<fixture/>');
  expect(f.seen).toEqual(['host:tport:serial:test-device', "exec:screencap '-p'"]);
});

test('仅授予单一 ADB 端点的 Activity 显式启用网络隔离和 shell', async () => {
  const {hostToolsArgs} = await import('../../../scripts/commander-workflow/skill-tools-mcp.mjs');
  const args = hostToolsArgs('/private/fixture/binding.json', 'digest', '/private/fixture/tools',
    '/private/fixture/auth', {mediated: true, registeredOnly: true, nativeAdbSocket: '/private/fixture/adb.sock', nativeAdbEvidence: '/private/fixture/observations'});
  expect(args).toContain('network_proxy');
  expect(args.some((value, index) => value === '--disable' && args[index + 1] === 'shell_tool')).toBe(false);
  expect(args.at(-1)).toContain('"unix_sockets"={"/private/fixture/adb.sock"="allow"}');
  expect(args.at(-1)).toContain('"allow_local_binding"=false');
  expect(args.at(-1)).toContain('"dangerously_allow_all_unix_sockets"=false');
  expect(args.at(-1)).toContain('"/private/fixture/auth"="deny"');
  expect(args.at(-1)).toContain('"/private/fixture/observations"="write"');
  expect(args.some((value, index) => value === '--disable' && args[index + 1] === 'view_image')).toBe(false);
});
