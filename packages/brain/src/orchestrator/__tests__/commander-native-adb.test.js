import net from 'node:net';
import {execFile} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync} from 'node:fs';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, expect, test} from 'vitest';
import {bindWorkerAdb,openActivityAdb} from '../../../scripts/commander-workflow/activity-adb.mjs';
import {archiveActivityHandoff} from '../../../scripts/commander-workflow/activity-handoff.mjs';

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

async function fixture(options = {}) {
  const dir = realpathSync(await mkdtemp(path.join(options.worker ? process.cwd() : os.tmpdir(), '.activity-adb-')));
  listeners.push(() => rm(dir, {recursive: true, force: true}));
  const device = 'test-device';
  const seen = [];
  let transportId=1;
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
        else if (service === 'host:tport:serial:test-device') socket.write(Buffer.concat([Buffer.from('OKAY'), Buffer.from([transportId, 0, 0, 0, 0, 0, 0, 0])]));
        else if(service === 'host-serial:test-device:features') socket.end(Buffer.concat([Buffer.from('OKAY'),frame('shell_v2')]));
        else if(service.includes(':uiautomator dump /dev/tty')){
          socket.end(Buffer.concat([Buffer.from('OKAY'),shellV2(1,Buffer.from('<hierarchy><node/></hierarchy>')),shellV2(3,Buffer.from([0]))]));
        }else if(service.includes('uiautomator dump /sdcard/window.xml')){
          socket.end(Buffer.concat([Buffer.from('OKAY'),shellV2(1,Buffer.from('UI hierchary dumped to: /sdcard/window.xml\n')),shellV2(3,Buffer.from([0]))]));
        }else if(service.includes(':cat ')){
          socket.end('OKAY<hierarchy><node/></hierarchy>');
        }else if(service.includes(':input ')){
          socket.end(options.missingExit?Buffer.from('OKAY'):Buffer.concat([Buffer.from('OKAY'),shellV2(3,Buffer.from([0]))]));
        }else socket.end('OKAY<fixture/>');
      }
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  listeners.push(() => new Promise(resolve => upstream.close(resolve)));
  let valid = true;
  const deadlineMs=Date.now()+15000;
  const workDir=path.join(dir,'action');
  const identity={task_id:'task',run_id:'run',activity_key:'activity',action_id:'current-action'};
  let channel;
  if(options.worker){
    mkdirSync(workDir,{mode:0o700});
    mkdirSync(path.join(dir,'evidence'),{mode:0o700});
    const entry='native-provider.mjs';
    const provider=`export async function bindActivityAdb(){return {
      port:${upstream.address().port},serial:${JSON.stringify(device)},authorize:async()=>true,
      captureObservation:async()=>({}),recordControl:async()=>{},withOperation:async operation=>operation(),
    }}`;
    writeFileSync(path.join(dir,entry),provider,{mode:0o600});
    channel=await bindWorkerAdb({spec:{access:'control',entry},hostTools:{
      cwd:dir,files:{[entry]:createHash('sha256').update(provider).digest('hex')},deadline_ms:deadlineMs,
    },identity,workDir,controlEvidenceRoot:options.controlEvidenceRoot,assertOwner:options.assertOwner});
  }else{
    channel=await openActivityAdb({
      socketPath:path.join(dir,'adb.sock'),port:upstream.address().port,serial:device,deadlineMs,
      authorize:async()=>valid,control:options.control,recordObservation:options.recordObservation,withOperation:options.withOperation,
    });
  }
  const socketPath=channel.socketPath??path.join(dir,'adb.sock');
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
  return {request, seen, socketPath,dir,workDir,identity,deadlineMs,channel,reconnect:()=>{transportId++;},revoke:()=>{valid=false;}};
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
  expect(stdout).toBe('<hierarchy><node/></hierarchy>');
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


test('原生点击需要当前观察，派出前留痕并核实 ADB 退出码', async () => {
  const events=[];
  const f=await fixture({control:{record:event=>events.push(event)}});
  const select='host:transport:test-device';
  const tree='shell,v2,raw:uiautomator dump /dev/tty';
  const tap='shell,v2,raw:input tap 10 20';
  expect(await f.request(select,tap)).toMatch(/^OKAYFAIL/);
  expect(await f.request(select,tree)).toContain('<hierarchy><node/></hierarchy>');
  expect(await f.request(select,tap)).toMatch(/^OKAYOKAY/);
  expect(events.map(({state,operation})=>[state,operation])).toEqual([['attempted','input tap 10 20'],['terminal','input tap 10 20']]);
  expect(await f.request(select,tap)).toMatch(/^OKAYFAIL/);
  expect(f.seen.filter(v=>v===tap)).toHaveLength(1);
});

test('缺失 ADB 终态时，当次活动所有后续点击拒绝', async () => {
  const events=[];
  const f=await fixture({missingExit:true,control:{record:event=>events.push(event)}});
  const select='host:transport:test-device';
  const tree='shell,v2,raw:uiautomator dump /dev/tty';
  const tap='shell,v2,raw:input tap 10 20';
  await f.request(select,tree);
  expect(await f.request(select,tap)).toMatch(/^OKAYFAIL/);
  await f.request(select,tree);
  expect(await f.request(select,tap)).toMatch(/^OKAYFAIL/);
  expect(events.map(e=>e.state)).toEqual(['attempted']);
  expect(f.seen.filter(v=>v===tap)).toHaveLength(1);
});


test.skipIf(!existsSync(nativeAdb))('原装 ADB CLI 按观测交替执行点击、滑动和返回',async()=>{
  const events=[];
  const f=await fixture({control:{record:event=>events.push(event)}});
  for(const operation of [
    ['tap','18','28'],
    ['swipe','20','400','20','160','350'],
    ['keyevent','4'],
  ]){
    await callAdb(f.socketPath,['shell','uiautomator','dump','/dev/tty']);
    await callAdb(f.socketPath,['shell','input',...operation]);
  }
  expect(events.filter(e=>e.state==='terminal').map(e=>[e.operation,e.exit_code])).toEqual([
    ['input tap 18 28',0],['input swipe 20 400 20 160 350',0],['input keyevent 4',0],
  ]);
});


test('原生控件树的证据由宿主接收，采证失败时不给触控授权',async()=>{
  const evidence=[],events=[];
  let canSave=false;
  const f=await fixture({control:{record:event=>events.push(event)},recordObservation:async artifact=>{
    if(!canSave)throw Error('fixture_storage');
    evidence.push(artifact);
  }});
  const select='host:transport:test-device';
  const tree='shell,v2,raw:uiautomator dump /dev/tty';
  const tap='shell,v2,raw:input tap 10 20';
  expect(await f.request(select,tree)).toMatch(/^OKAYFAIL/);
  expect(await f.request(select,tap)).toMatch(/^OKAYFAIL/);
  canSave=true;
  expect(await f.request(select,tree)).toContain('<hierarchy><node/></hierarchy>');
  expect(evidence[0].format).toBe('xml');
  expect(evidence[0].bytes.toString()).toBe('<hierarchy><node/></hierarchy>');
  expect(await f.request(select,tap)).toMatch(/^OKAYOKAY/);
});


test.skipIf(!existsSync(nativeAdb))('同一 Activity 的设备连接重新分配后拒绝继续下发',async()=>{
  const f=await fixture();
  await callAdb(f.socketPath,['exec-out','screencap','-p']);
  f.reconnect();
  await expect(callAdb(f.socketPath,['exec-out','screencap','-p'])).rejects.toThrow('Activity ADB request denied');
  expect(f.seen.filter(value=>value.startsWith('exec:'))).toHaveLength(1);
});


test.skipIf(!existsSync(nativeAdb))('只读取本次设备连接刚刚成功刷新的磁盘控件树',async()=>{
  const f=await fixture();
  const cat=()=>callAdb(f.socketPath,['exec-out','cat','/sdcard/window.xml']);
  await expect(cat()).rejects.toThrow('Activity ADB request denied');
  await callAdb(f.socketPath,['shell','uiautomator','dump','/sdcard/window.xml']);
  expect((await cat()).stdout).toBe('<hierarchy><node/></hierarchy>');
  await expect(cat()).rejects.toThrow('Activity ADB request denied');
});

test('主机能力查询回复前完成释放，连续读树请求不会撞上上一条的锁',async()=>{
  const f=await fixture({withOperation:async perform=>{
    const result=await perform();
    await new Promise(resolve=>setTimeout(resolve,35));
    return result;
  }});
  const feature='host-serial:test-device:features', select='host:tport:serial:test-device';
  const tree='shell,v2,TERM=tmux-256color,raw:uiautomator dump /dev/tty';
  expect(await f.request(feature)).toBe('OKAY0008shell_v2');
  expect(await f.request(select,tree)).toContain('<hierarchy>');
  expect(f.seen).toEqual([feature,select,tree]);
});


test('原生控制的每次终态有可归档的稳定引用，并只接纳当前动作的真回执',async()=>{
  const f=await fixture({worker:true});
  const select='host:tport:serial:test-device';
  const tree='shell,v2,raw:uiautomator dump /dev/tty';
  for(const operation of ['input tap 10 20','input tap 30 40']){
    expect(await f.request(select,tree)).toContain('<hierarchy>');
    expect(await f.request(select,'shell,v2,raw:'+operation)).toMatch(/^OKAY/);
    const latest=JSON.parse(readFileSync(f.channel.controlReceipt));
    expect(latest.path).toMatch(/^action\/native-adb-receipts\/[12]\.json$/);
  }
  await f.channel.close();
  const root=path.join(f.workDir,'native-adb-receipts');
  const firstRef='action/native-adb-receipts/1.json';
  const secondRef='action/native-adb-receipts/2.json';
  const firstFile=path.join(root,'1.json');
  const first=JSON.parse(readFileSync(firstFile));
  const latest=JSON.parse(readFileSync(f.channel.controlReceipt));
  expect(latest).toMatchObject({sequence:2,path:secondRef,operation:'input tap 30 40'});
  expect(first).toMatchObject({sequence:1,path:firstRef,operation:'input tap 10 20',state:'terminal',exit_code:0});
  const args={delivery:{schema:{type:'object'}},cwd:f.dir,directory:f.workDir,deadlineMs:f.deadlineMs,
    identity:f.identity,config:{roots:['evidence']},allowNativeAdbControlReceipt:true};
  const makeProposal=source=>({outputs:{number:42},handoff:{run:{first:source}}});
  expect(()=>archiveActivityHandoff({...args,allowNativeAdbControlReceipt:false,proposal:makeProposal(firstRef)})).toThrow();
  expect(()=>archiveActivityHandoff({...args,identity:{...f.identity,action_id:'other'},proposal:makeProposal(firstRef)})).toThrow();
  expect(()=>archiveActivityHandoff({...args,identity:{...f.identity,run_id:'other'},proposal:makeProposal(firstRef)})).toThrow();
  expect(()=>archiveActivityHandoff({...args,proposal:makeProposal('other/native-adb-receipts/1.json')})).toThrow();
  expect(()=>archiveActivityHandoff({...args,proposal:makeProposal('action/native-adb-receipts/../native-adb-last-control.json')})).toThrow();
  expect(()=>archiveActivityHandoff({...args,proposal:makeProposal('action/native-adb-last-control.json')})).toThrow();
  symlinkSync(firstFile,path.join(root,'3.json'));
  expect(()=>archiveActivityHandoff({...args,proposal:makeProposal('action/native-adb-receipts/3.json')})).toThrow();
  writeFileSync(path.join(root,'4.json'),JSON.stringify({...first,sequence:4,path:'action/native-adb-receipts/4.json',
    action_name:'adb-control-current-action-4',state:'attempted'}),{mode:0o600});
  expect(()=>archiveActivityHandoff({...args,proposal:makeProposal('action/native-adb-receipts/4.json')})).toThrow();
  writeFileSync(firstFile,JSON.stringify({...first,operation:'input tap 99 99'}),{mode:0o600});
  expect(()=>archiveActivityHandoff({...args,proposal:makeProposal(firstRef)})).toThrow();
  writeFileSync(firstFile,JSON.stringify(first),{mode:0o600});
  const proposal={outputs:{number:42},handoff:{run:{first:firstRef,second:secondRef}}};
  const archived=archiveActivityHandoff({...args,proposal});
  const read=role=>JSON.parse(readFileSync(path.join(f.workDir,'handoff',archived.evidence.run[role].file)));
  expect(read('first')).toEqual(first);
  expect(read('second')).toEqual(latest);
},15000);


test('只有尝试、缺少设备退出码时不发布稳定回执',async()=>{
  const f=await fixture({worker:true,missingExit:true});
  const select='host:tport:serial:test-device';
  await f.request(select,'shell,v2,raw:uiautomator dump /dev/tty');
  await f.request(select,'shell,v2,raw:input tap 10 20');
  await f.channel.close();
  expect(f.channel.hasUnconfirmedControl()).toBe(true);
  const current=JSON.parse(readFileSync(f.channel.controlReceipt));
  expect(current).toMatchObject({state:'attempted',sequence:1});
  expect(current).not.toHaveProperty('path');
  expect(existsSync(path.join(f.workDir,'native-adb-receipts','1.json'))).toBe(false);
});


test('Workflow Worker 失去运行所有权后拒绝向设备发出新指令', async () => {
  let owned=true;
  const f=await fixture({worker:true,assertOwner:async()=>{if(!owned)throw Error('ownership_lost');}});
  expect(await f.request('host:tport:serial:test-device','shell,v2,raw:uiautomator dump /dev/tty')).toContain('<hierarchy>');
  const count=f.seen.length;
  owned=false;
  expect(await f.request('host:tport:serial:test-device','shell,v2,raw:uiautomator dump /dev/tty')).not.toContain('<hierarchy>');
  expect(f.seen).toHaveLength(count);
});

test('stock ADB paste is an explicitly granted single action after current observation', async () => {
  const select='host:tport:serial:test-device';
  const tree='shell,v2,raw:uiautomator dump /dev/tty';
  const paste='shell,v2,raw:input keyevent 279';
  const events=[];
  const denied=await fixture({control:{record:async()=>{throw Error('must not dispatch');}}});
  await denied.request(select,tree);
  expect(await denied.request(select,paste)).toMatch(/FAIL/);
  expect(denied.seen).not.toContain(paste);
  const allowed=await fixture({control:{allowPaste:true,record:async event=>events.push(event)}});
  await allowed.request(select,paste);
  expect(allowed.seen).not.toContain(paste);
  await allowed.request(select,tree);
  await allowed.request(select,paste);
  expect(events.map(({state,operation})=>[state,operation])).toEqual([
    ['attempted','input keyevent 279'],['terminal','input keyevent 279'],
  ]);
  await allowed.request(select,paste);
  expect(allowed.seen.filter(operation=>operation===paste)).toHaveLength(1);
});

test('委派父 Agent 的连续操作终态可由注册根目录的真实验收器分别读回',async()=>{
  const {prepareCheckerEvidence,readCheckerEvidence}=await import('../../../scripts/commander-workflow/checker-evidence.mjs');
  const f=await fixture({worker:true,controlEvidenceRoot:'evidence'});
  const reader=prepareCheckerEvidence({cwd:f.dir,config:{roots:['evidence']},request:{nonce:'probe'},
    directory:path.join(f.dir,'reads'),deadlineMs:f.deadlineMs});
  const paths=[];
  for(const op of ['input tap 10 20','input tap 30 40']){
    await f.request('host:tport:serial:test-device','shell,v2,raw:uiautomator dump /dev/tty');
    expect(await f.request('host:tport:serial:test-device','shell,v2,raw:'+op)).toMatch(/^OKAY/);
    paths.push(JSON.parse(readFileSync(f.channel.controlReceipt)).path);
  }
  expect(paths[0]).not.toBe(paths[1]);
  for(const [i,ref] of paths.entries()){
    const {bytes}=readCheckerEvidence(reader,{path:ref},{includeBytes:true});
    expect(JSON.parse(bytes)).toMatchObject({state:'terminal',sequence:i+1,identity:f.identity,path:ref});
  }
  expect(()=>readCheckerEvidence(reader,{path:path.relative(f.dir,f.channel.controlReceipt)})).toThrow('checker_evidence_path_invalid');
});
