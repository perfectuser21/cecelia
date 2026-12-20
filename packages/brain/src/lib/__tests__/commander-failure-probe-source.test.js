import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { FAILURE_PROBE_SOURCE } from '../commander-failure-probe-source.js';
const encodedProbe=Buffer.from(FAILURE_PROBE_SOURCE).toString('base64');

const run=body=>JSON.parse(execFileSync('python3',['-I','-c',`
import types,base64,json,tempfile,os,fcntl,pathlib,math
p=types.ModuleType('probe');exec(compile(base64.b64decode(${JSON.stringify(encodedProbe)}),'brain-failure-probe','exec'),p.__dict__)
${body}
`],{encoding:'utf8',timeout:10000,maxBuffer:100000}));
it('既存锁排他/忙拒绝且不创建缺失锁；真实原037 numeric closed形状',()=>{
 const r=run(`
with tempfile.TemporaryDirectory() as d:
 root=pathlib.Path(d).resolve(); path=root/'lock';path.write_bytes(b'');p.lock(path)
 blocked=False
 fd=os.open(path,os.O_RDONLY)
 try:
  try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
  except BlockingIOError:blocked=True
 finally:os.close(fd)
 missing=False
 try:p.lock(root/'missing')
 except FileNotFoundError:missing=True
 print(json.dumps({'blocked':blocked,'missing':missing,'notCreated':not (root/'missing').exists()}))
`);expect(r).toEqual({blocked:true,missing:true,notCreated:true});
});
it('正规原件能读，symlink/FIFO/越预算原件拒绝，不改原件',()=>{
 expect(run(`
with tempfile.TemporaryDirectory() as d:
 root=pathlib.Path(d).resolve();(root/'real').write_bytes(b'raw');(root/'link').symlink_to(root/'real');os.mkfifo(root/'fifo')
 rejected=[]
 for name,limit in [('link',100),('fifo',100),('real',2)]:
  try:p.regular(root/name,limit)
  except (ValueError,OSError):rejected.append(name)
 print(json.dumps({'raw':p.regular(root/'real').decode(),'rejected':rejected}))
`)).toEqual({raw:'raw',rejected:['link','fifo','real']});
});
it('旧网关已退役，等待子任务和读取会话均须在生成 CLI 调用前明确拒绝',()=>{
 const result=run(`
from unittest.mock import patch
reasons=[]
with patch('subprocess.run',side_effect=ValueError('unexpected CLI')) as invoke:
 for method in ['tools.invoke','sessions.list']:
  try:p.rpc(method,{})
  except ValueError as error:reasons.append(str(error))
 print(json.dumps({'calls':invoke.call_count,'reasons':reasons}))
`);
 expect(result).toEqual({calls:0,reasons:['legacy_gateway_proof_unavailable','legacy_gateway_proof_unavailable']});
 expect(FAILURE_PROBE_SOURCE).not.toContain('/opt/homebrew/bin/openclaw');
});
for (const candidate of [false, true]) it(`原037 epoch closed及完整原件可读回（candidate=${candidate}）；源码不执行status/手机/原件写入`,()=>{
 const value=run(`
from unittest.mock import patch
with tempfile.TemporaryDirectory() as d:
 home=pathlib.Path(d).resolve(); rid='wfd-aaaaaaaa-1111-2222-3333-444444444444';root=home/'wf-agent-runs'/rid;root.mkdir(parents=True)
 (root/'evidence').mkdir();runtime=home/${candidate ? JSON.stringify('.local/share/zenithjoy/phone-candidates/'+'a'.repeat(40)+'/runtime/commander') : JSON.stringify('.openclaw/commander')};runtime.mkdir(parents=True)
 e={'run_id':rid,'task_id':'task','input':{'title':'原输入'},'contract':{'resources':{}}};b={'run_id':rid,'task_id':'task','nonce':'actualnonce','child_run_id':'child','child_session_key':'agent:skill-factory:subagent:session','parent_session_key':'parent'}
 ${candidate ? "e['execution_location']={'runtime_root':'~/.local/share/zenithjoy/phone-candidates/"+'a'.repeat(40)+"/runtime/commander'}" : ''}
 values={'envelope.json':e,'input.json':e['input'],'contract.json':e['contract'],'agent-binding.json':b,'agent-request.json':dict(b),'handoff-closed.json':{'at':1792398259.758255},'spawn-claimed.json':{'nonce':'actualnonce'},'cleanup-root-start.json':{},'cleanup-root-end.json':{},'root-identity.json':{},'preflight.json':{},'shell-preflight.json':{},'shell-cleanup.json':{}}
 raw=b'fixture runtime rehashed, never executed'
 (runtime/'wf-v2.py').write_bytes(raw)
 files={'wf-v2.py':p.hashlib.sha256(raw).hexdigest()};(runtime/'runtime-manifest.json').write_text(json.dumps({'files':files}))
 for name,value in values.items():(root/name).write_text(json.dumps(value))
 (root/'.worker.lock').touch();(root/'raw').write_bytes(b'cleanup evidence')
 (root/'cleanup.json').write_text(json.dumps({'_shell':{'files':[{'path':str(root/'raw'),'sha256':'unused-but-rehashed'}]}}))
 original_rpc=p.rpc
 def rpc(method,args):return {'sessions':[{'key':b['child_session_key'],'hasActiveRun':False,'activeRunIds':[],'hasActiveSubagentRun':False}]} if method=='sessions.list' else {'durable':'fixture-only'}
 with patch.object(p.Path,'home',return_value=home),patch.object(p,'rpc',rpc):
  o=p.worker({'envelope':e,'cleanup_deadline_ms':0})
  # Recheck uses the same held inode, rather than creating or reacquiring the lock.
  again=p.worker({'envelope':e,'cleanup_deadline_ms':0},True)
  ok=o['nonce_closed'] and o['worker_exclusive'] and o['files']==again['files']
  with patch('subprocess.run',side_effect=ValueError('unexpected CLI')) as invoke,patch.object(p,'rpc',original_rpc):
   reason=None
   try:p.worker({'envelope':e,'cleanup_deadline_ms':0},True)
   except ValueError as error:reason=str(error)
  rejected=[]
  for name in ['agent-completion.json','execution-failure.json','agent-terminal.json','child-stop-readback.json','delivery.json','agent-delivery.json']:
   (root/name).write_text('{}')
   try:p.worker({'envelope':e,'cleanup_deadline_ms':0},True)
   except ValueError:rejected.append(name)
   (root/name).unlink()
  (runtime/'wf-v2.py').write_bytes(b'changed runtime')
  try:p.worker({'envelope':e,'cleanup_deadline_ms':0},True)
  except ValueError:rejected.append('runtime')
  for fd in p.fds:os.close(fd)
 print(json.dumps({'valid':ok,'reason':reason,'calls':invoke.call_count,'rawhash':o['files'][0]['sha256'],'rejected':rejected}))
`);expect(value.valid).toBe(true);expect(value).toMatchObject({reason:'legacy_gateway_proof_unavailable',calls:0});expect(value.rawhash).toMatch(/^[a-f0-9]{64}$/);expect(value.rejected).toEqual(['agent-completion.json','execution-failure.json','agent-terminal.json','child-stop-readback.json','delivery.json','agent-delivery.json','runtime']);
});


const controllerFixture = `
import shutil,atexit
RealPath=pathlib.Path
base=RealPath(tempfile.mkdtemp()).resolve();atexit.register(shutil.rmtree,base);home=base/'user';alias=base/'openclaw-phone'
managed=home/'Library/Application Support/ZenithJoy/phone-runtime-20261011'
(managed/'locks').mkdir(parents=True);serial='ANGYVB4402004137'
guard=managed/'locks'/(serial+'.guard');guard.write_bytes(b'')
alias.symlink_to(managed, target_is_directory=True)
def FixturePath(*args,**kwargs):
 if args and str(args[0]).startswith('/private/tmp/openclaw-phone'):
  args=(str(alias)+str(args[0])[len('/private/tmp/openclaw-phone'):],*args[1:])
 return RealPath(*args,**kwargs)
FixturePath.home=lambda:home
p.Path=FixturePath
p.pwd=types.SimpleNamespace(getpwuid=lambda uid:types.SimpleNamespace(pw_dir=str(home)))
data={'host':'xian-m4','profile':'legacy','serial':serial}
`;
const controllerRun = body => run(controllerFixture + body);
it('controller fixture构造与join只使用自身隔离目录，兼容不同Python pathlib构造协议',()=>{
 const r=controllerRun("print(json.dumps({'root':str(p.Path('/private/tmp/openclaw-phone')),'guard':str(p.Path('/private/tmp/openclaw-phone')/'locks'/(serial+'.guard')),'expected_root':str(alias),'expected_guard':str(alias/'locks'/(serial+'.guard'))}))");
 expect(r.root).toBe(r.expected_root);expect(r.guard).toBe(r.expected_guard);
});
it('真实官方兼容alias指向精确受管根，锁同一正规guard并原身份复核', () => {
 const r=controllerRun(`
first=p.controller(data);second=p.controller(data,True)
print(json.dumps({'first':first,'same':first==second,'original_inode':guard.stat().st_ino,'held_inode':os.fstat(p.fds[-1]).st_ino}))
`);expect(r.first).toEqual({host:'xian-m4',serial:'ANGYVB4402004137',profile:'legacy',owner:'free',guard_exclusive:true});expect(r.same).toBe(true);expect(r.held_inode).toBe(r.original_inode);
});
it('原regular legacy根保持，无需兼容例外', () => {
 expect(controllerRun(`
alias.unlink();(managed/'locks').rename(base/'locks-save');alias.mkdir();(base/'locks-save').rename(alias/'locks')
print(json.dumps(p.controller(data)))
`).guard_exclusive).toBe(true);
});
for (const field of ['host','profile','serial']) it(`受管alias例外不跨冻结身份：${field}`,()=>{
 expect(controllerRun(`
data[${JSON.stringify(field)}]=${JSON.stringify(field==='host'?'xian-m1':field==='profile'?'other':'OTHER123')}
rejected=False
try:p.controller(data)
except (ValueError,FileNotFoundError):rejected=True
print(json.dumps({'rejected':rejected}))
`).rejected).toBe(true);
});
for (const [name, mutation] of Object.entries({
 '任意目标':"other=base/'other';other.mkdir();alias.unlink();alias.symlink_to(other)",
 'canonical根含symlink':"managed.rename(base/'real-managed');managed.symlink_to(base/'real-managed')",
 'guard忙':"busy=os.open(guard,os.O_RDONLY);fcntl.flock(busy,fcntl.LOCK_EX|fcntl.LOCK_NB)",
 'owner锁symlink':"(managed/'locks'/(serial+'.lock')).symlink_to(base/'missing-owner')",
})) it(`初始拒绝不可信controller：${name}`,()=>{
 expect(controllerRun(mutation+`
rejected=False
try:p.controller(data)
except (ValueError,FileNotFoundError,BlockingIOError):rejected=True
print(json.dumps({'rejected':rejected}))
`).rejected).toBe(true);
});
for (const [name, mutation] of Object.entries({
 '同目标换alias inode':"alias.rename(base/'old-alias');alias.symlink_to(managed)",
 '换root inode':"managed.rename(base/'old-root');(managed/'locks').mkdir(parents=True);(managed/'locks'/(serial+'.guard')).write_bytes(b'')",
 '换locks inode':"(managed/'locks').rename(managed/'old-locks');(managed/'locks').mkdir();(managed/'locks'/(serial+'.guard')).write_bytes(b'')",
 '换guard inode':"guard.rename(guard.with_name('old-guard'));guard.write_bytes(b'')",
 '改alias目标':"other=base/'other';(other/'locks').mkdir(parents=True);(other/'locks'/(serial+'.guard')).write_bytes(b'');alias.unlink();alias.symlink_to(other)",
})) it(`已持guard后身份漂移拒绝：${name}`,()=>{
 expect(controllerRun(`
p.controller(data)
`+mutation+`
rejected=False
try:p.controller(data,True)
except (ValueError,FileNotFoundError):rejected=True
print(json.dumps({'rejected':rejected}))
`).rejected).toBe(true);
});
for (const moment of ['before','after']) for (const [name,mutation] of Object.entries({
 '同目标alias':"alias.rename(base/'old-alias');alias.symlink_to(managed)",
 'root':"managed.rename(base/'old-root');(managed/'locks').mkdir(parents=True);(managed/'locks'/(serial+'.guard')).write_bytes(b'')",
 'locks':"(managed/'locks').rename(managed/'old-locks');(managed/'locks').mkdir();(managed/'locks'/(serial+'.guard')).write_bytes(b'')",
 'guard':"guard.rename(guard.with_name('old-guard'));guard.write_bytes(b'')",
})) it(`初始flock ${moment}换${name}，不可持旧锁查新目录`,()=>{
 expect(controllerRun(`
original_lock=p.lock
def changing_lock(path):
 ${moment==='before'?mutation:'pass'}
 fd=original_lock(path)
 ${moment==='after'?mutation:'pass'}
 return fd
p.lock=changing_lock
rejected=False
try:p.controller(data)
except (ValueError,FileNotFoundError):rejected=True
print(json.dumps({'rejected':rejected}))
`).rejected).toBe(true);
});
it('受管authority来自实际uid账户，不跟随HOME/Path.home污染',()=>{
 expect(controllerRun(`
os.environ['HOME']=str(base/'env-home')
p.Path.home=classmethod(lambda cls:cls(base/'env-home'))
print(json.dumps(p.controller(data)))
`).guard_exclusive).toBe(true);
});
it('即使解析到同一managed根，非冻结原文relative link也拒绝',()=>{
 expect(controllerRun(`
alias.unlink();alias.symlink_to(os.path.relpath(managed,alias.parent))
rejected=False
try:p.controller(data)
except ValueError:rejected=True
print(json.dumps({'rejected':rejected}))
`).rejected).toBe(true);
});
