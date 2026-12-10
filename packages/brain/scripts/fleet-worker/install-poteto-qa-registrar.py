#!/usr/bin/python3 -I
"""M4 独立验收登记器。使用受保护发行的 /usr/bin/python3 -I 运行。
apply 从已批准的活动 QA 发行安装服务。首次 --node-source 只读取已固定的 arm64 Node 发行字节。
--review-key-stdin 接收凭据管理器映射的 Ed25519 私钥。密钥映射独立于各发行生命周期。
rollback 恢复此次安装前的配置与 launchd 状态。已有上一版时，先走原生 QA 发行回退。
"""
import argparse
import base64
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import pwd
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time

MODULE = 'packages/brain/scripts/fleet-worker/'
LABEL = 'com.perfect21.poteto-qa-registrar'
NODE_SHA = 'ff9365ccf73e95b7ac69867418124973addde63043650c0db96bd6a722c53cd8'
VERSION = 'v22.23.5'
REQUIREMENT = 'identifier "node" and anchor apple generic and certificate leaf[subject.OU] = "HX7739G8FX"'
ENV = {'PATH':'/usr/bin:/bin:/usr/sbin:/sbin', 'HOME':'/var/empty', 'LANG':'C'}
SAFE_SHA = re.compile(r'[0-9a-f]{40}')
SERVICE = 'system/' + LABEL


def check(test, message):
    if not test:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def packed(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True) + '\n').encode()


def run(args):
    return subprocess.check_output(args, env=ENV, cwd='/', stderr=subprocess.DEVNULL, timeout=40).decode().strip()


def read_fd(file, limit):
    data = file.read(limit+1)
    check(0 < len(data) <= limit, 'file_size_invalid')
    return data


def atomic(path, data, mode, uid=None):
    fd, tmp = tempfile.mkstemp(prefix='.registrar-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            if uid is not None and os.getuid() == 0:
                os.fchown(stream.fileno(), uid, -1)
            os.fchmod(stream.fileno(), mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.lexists(tmp):
            os.unlink(tmp)


def optional(data):
    return base64.b64encode(data).decode() if data is not None else None


class Launchd:
    def info(self):
        result = subprocess.run(['/bin/launchctl','print',SERVICE], cwd='/',env=ENV,timeout=15,capture_output=True)
        if result.returncode == 0:
            return result.stdout.decode()
        check(result.returncode == 113 or b'Could not find service' in result.stderr, 'launchd_unavailable')
        return None

    def loaded(self):
        return self.info() is not None

    def start(self, host):
        run(['/bin/launchctl','bootstrap','system',str(host.plist)])

    def stop(self, host):
        if self.loaded():
            run(['/bin/launchctl','bootout',SERVICE])
        for _ in range(40):
            if not self.loaded():
                host.remove_stale_socket()
                return
            time.sleep(.25)
        raise ValueError('stop_unconfirmed')

    def ready(self, host, rev):
        for _ in range(40):
            pid = re.search(r'^\s*pid = ([1-9][0-9]*)$', self.info() or '', re.M)
            if pid and host.sock.exists():
                s = host.sock.lstat()
                check(stat.S_ISSOCK(s.st_mode) and s.st_uid == 0 and s.st_gid == pwd.getpwnam('_cecelia').pw_gid
                      and stat.S_IMODE(s.st_mode) == 0o660, 'socket_identity_invalid')
                try:
                    sockets = run(['/usr/sbin/lsof','-nP','-a','-p',pid[1],'-U','-Fn']).splitlines()
                    cmd = run(['/bin/ps','-ww','-p',pid[1],'-o','command='])
                    if 'n'+str(host.sock) in sockets and cmd == ' '.join(host.arguments(rev)[-4:]):
                        return True
                except subprocess.SubprocessError:
                    pass
            time.sleep(.25)
        return False


class Host:
    def __init__(self, root=Path('/'), owner=0, qa=None):
        self.root, self.owner = root, owner
        self.qa = pwd.getpwnam('_cecelia').pw_uid if qa is None else qa
        lib = root/'usr/local/libexec/cecelia'
        self.state = lib/'poteto-qa-registrar'
        self.releases = lib/'poteto-qa-releases'
        self.authority = lib/'pstack-qa-rollout'
        self.combined = lib/'pstack-combined-rollout'
        self.node = self.state/('node-'+NODE_SHA)
        self.config = root/'usr/local/etc/cecelia'
        self.settings = self.config/'poteto-qa-case-registration.json'
        self.private = self.config/'poteto-qa-case-review-key.pem'
        self.public = self.config/'poteto-qa-review-public.pem'
        self.final_key = self.config/'poteto-qa-signing-key.pem'
        self.plist = root/'Library/LaunchDaemons'/(LABEL+'.plist')
        self.sock = root/'usr/local/var/run/cecelia/poteto-qa-registration.sock'
        self.stage_outbox = root/'usr/local/var/cecelia/poteto-qa-stage-outbox'
        self.ctl = Launchd()

    def directory(self, target, create=False):
        check(target.is_absolute() and (target == self.root or self.root in target.parents), 'directory_invalid')
        current = self.root
        for part in ('', *target.relative_to(self.root).parts):
            current = current/part
            if create and not os.path.lexists(current):
                try:
                    current.mkdir(mode=0o755)
                    current.chmod(0o755)
                except FileExistsError:
                    pass
            s = current.lstat()
            check(stat.S_ISDIR(s.st_mode) and s.st_uid == self.owner and not s.st_mode & 0o022, 'directory_unprotected')

    def layout(self):
        self.directory(self.state, True)
        self.directory(self.sock.parent, True)

    def stage_outbox_directory(self, create=False):
        self.directory(self.stage_outbox.parent, create)
        created = False
        if create:
            try:
                self.stage_outbox.mkdir(mode=0o700)
                created = True
            except FileExistsError:
                pass
        fd = os.open(self.stage_outbox, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            if created:
                os.fchown(fd, self.qa, -1)
                os.fchmod(fd, 0o700)
                os.fsync(fd)
            info = os.fstat(fd)
            check(info.st_uid == self.qa and stat.S_IMODE(info.st_mode) == 0o700, 'stage_outbox_unprotected')
        finally:
            os.close(fd)
        if created:
            fd = os.open(self.stage_outbox.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)

    def read(self, file, *, issuer=False, private=False, limit=4*1024*1024):
        self.directory(file.parent)
        fd = os.open(file, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        with os.fdopen(fd,'rb') as stream:
            s = os.fstat(fd)
            check(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_uid in ([self.owner,self.qa] if issuer else [self.owner])
                  and not s.st_mode & (0o077 if private else 0o022), 'file_unprotected')
            return read_fd(stream,limit)

    def attest_combined(self, directory):
        for name in ('rollout','ports','transaction','cas','stage-contract','identity'):
            self.read(directory/(name+'.cjs'))
        self.install_node()
        result = subprocess.check_output([str(self.node),'--no-addons','--no-global-search-paths',
            str(directory/'rollout.cjs'),'attest'],cwd='/',env=ENV,timeout=120,stderr=subprocess.DEVNULL)
        return json.loads(result)

    def source_manifest(self, rev):
        proof=self.authority/rev
        raw=self.read(proof/'source-and-incumbent.json')
        if os.path.lexists(self.combined/rev):
            plan=json.loads(self.read(self.combined/rev/'plan.json'))
            sums=self.read(proof/'SHA256SUMS')
            bundle=digest(sums)
            check(plan.get('qaBundle')==bundle==self.read(proof/'APPROVED-SHA256SUMS').decode().strip(),
                  'combined_qa_inventory_changed')
            for name,data in [('source-and-incumbent.json',raw),
                              ('expected-launcher-profile.json',self.read(proof/'expected-launcher-profile.json'))]:
                entries=[line for line in sums.splitlines() if line.endswith(b'  contract/'+name.encode())]
                check(entries==[(digest(data)+'  contract/'+name).encode()],'combined_qa_contract_changed')
        return json.loads(raw)

    def combined_members_supported(self, plan, rev, pins):
        if 'member_schema' not in plan:
            return len(pins) == 7
        if plan['member_schema'] != 'poteto-combined-members/v1':
            return False
        lib = self.combined.parent
        active = {
            'qa': self.config/'poteto-qa-launcher.json',
            'launcher': self.config/'coding-launcher.json',
            'runner': self.config/'poteto-runner.json',
            'researchAdmission': lib/'managed-investigation-releases'/'admissions'/(rev+'.json'),
        }
        fleet = {
            'fleetWorker': 'fleet-worker.cjs',
            'codingHttp': 'coding-http.cjs',
            'codingRunner': 'coding-runner.cjs',
            'codingPoteto': 'coding-poteto.cjs',
            'qaContract': 'qa-author-contract.cjs',
            'investigation': 'managed-investigation.cjs',
            'investigationRelease': 'managed-investigation-release.cjs',
            'localResourceAdmission': 'local-resource-admission.cjs',
        }
        targets = {**active, **{key: lib/'fleet-worker'/filename for key, filename in fleet.items()}}
        members = plan['members']
        return (set(active) <= set(members) <= set(targets) and bool(fleet.keys() & members.keys())
                and all(member.get('destination') == str(targets[key]) for key, member in members.items()))

    def combined_activation(self, rev, source, active_bytes):
        directory=self.combined/rev
        journal=directory/'transaction.json'
        raw=self.read(journal,private=True)
        tx=json.loads(raw)
        plan=json.loads(self.read(directory/'plan.json'))
        att=self.attest_combined(directory)
        official=att['source']
        check(att.get('phase')==tx.get('phase')=='candidate_active' and tx.get('resumeFrom')=='candidate_held'
              and att.get('draining') is False and att['owner']==tx['owner'] and tx['owner']
              and att['heldBoot']==tx['heldBoot'] and att['activeBoot']==tx['activeBoot']
              and all(tx[k] for k in ('initialBoot','heldBoot','activeBoot'))
              and len({tx['initialBoot'],tx['heldBoot'],tx['activeBoot']})==3,'combined_activation_unconfirmed')
        check(plan['scope']=='APPROVED-EXACT-MAIN' and official==tx['source']
              and official['release']==official['brainSha']==plan['revision']==source['revision']==rev
              and SAFE_SHA.fullmatch(official['tree']) and official['tree']==plan['tree']==source['tree']
              and official['brainVersion']==official['version']==plan['version'] and official['version']
              and type(official['run']) is int and official['run']>0, 'combined_release_mismatch')
        pins=att['pinnedMembers']
        check(self.combined_members_supported(plan, rev, pins) and 'qa' in pins
              and all(re.fullmatch(r'[0-9a-f]{64}',v) for v in pins.values())
              and pins==tx['after']=={k:m['after'] for k,m in plan['members'].items()}
              and pins=={k:m['sha'] for k,m in tx['steps']['apply'].items()}, 'combined_members_changed')
        pointer=self.config/'poteto-qa-launcher.json'
        st=pointer.lstat()
        stamp={'device':st.st_dev,'inode':st.st_ino,'uid':st.st_uid,'gid':st.st_gid,'mode':st.st_mode}
        check(plan['members']['qa']['destination']==str(pointer) and stamp==tx['steps']['apply']['qa']['stamp']
              and digest(active_bytes)==pins['qa'] and self.read(pointer)==active_bytes
              and self.read(journal,private=True)==raw, 'active_pointer_changed')

    def single_activation(self, rev, active_bytes):
        proof=self.authority/rev
        tx = json.loads(self.read(proof/'transaction.json'))
        identity = json.loads(self.read(proof/'IDENTITY.json'))
        check(identity.get('revision') == rev and type(identity.get('pr')) is int and identity['pr']>0
              and type(identity.get('run')) is int and identity['run']>0
              and tx.get('phase')=='candidate_active' and tx.get('revision')==rev and tx.get('resumeFrom')=='candidate_held'
              and tx.get('restartIntent',{}).get('rollback') is False and tx.get('heldBoot') and tx.get('resumedBoot')
              and tx['heldBoot']!=tx['resumedBoot'] and tx.get('target',{}).get('sha')==digest(active_bytes), 'native_activation_unconfirmed')
        live_stat=(self.config/'poteto-qa-launcher.json').lstat()
        written=tx.get('written',{})
        check((written.get('dev'),written.get('inode'),written.get('gid')) ==
              (live_stat.st_dev,live_stat.st_ino,live_stat.st_gid),'active_pointer_changed')

    def authorized(self, rev):
        check(bool(SAFE_SHA.fullmatch(rev)), 'revision_invalid')
        release, proof = self.releases/rev, self.authority/rev
        active_bytes=self.read(self.config/'poteto-qa-launcher.json')
        active=json.loads(active_bytes)
        source=self.source_manifest(rev)
        check(active.get('release')==str(release/'launcher') and active.get('launcher')==str(release/'launcher/run-poteto-qa')
              and active==json.loads(self.read(proof/'expected-launcher-profile.json'))
              and self.read(release/'SOURCE_REVISION').decode().strip()==rev, 'native_activation_unconfirmed')
        if os.path.lexists(self.combined/rev):
            self.combined_activation(rev,source,active_bytes)
        else:
            self.single_activation(rev,active_bytes)
        hashes = source['source_sha256_by_path']
        check(source['revision']==rev and all(MODULE+n in hashes for n in
              ('poteto-qa-registrar-service.mjs','poteto-qa-registrar-replay.mjs')), 'registrar_missing_from_release')
        for name, expected in hashes.items():
            check(isinstance(name,str) and not Path(name).is_absolute() and name==str(Path(name))
                  and '..' not in Path(name).parts, 'source_path_invalid')
            if name not in ('package-lock.json','packages/brain/package-lock.json'):
                check(name.startswith('packages/brain/') and digest(self.read(release/name))==expected, 'source_digest_mismatch')
        # Native QA stages the pinned marked package beside the hashed source modules.
        # Every possible local dependency and its parent must share the release ownership.
        for directory, dirs, files in os.walk(release/'packages', followlinks=False):
            self.directory(Path(directory))
            for name in dirs:
                self.directory(Path(directory)/name)
            for name in files:
                self.read(Path(directory)/name)
        binding = source['issuer']
        old = Path(binding['incumbent'])
        target = release/'staging/issuer.json'
        check(old.parent.parent.parent==self.releases and SAFE_SHA.fullmatch(old.parent.parent.name)
              and old==old.parent.parent/'staging/issuer.json' and binding['target']==str(target)
              and binding['replace_only']=={'probe_profile':str(release/'staging/probe.json')}, 'issuer_binding_invalid')
        old_bytes=self.read(old,issuer=True,private=True)
        check(digest(old_bytes)==source['preserved_input_sha256'][str(old)], 'issuer_changed')
        issuer={**json.loads(old_bytes),**binding['replace_only']}
        check(json.loads(self.read(target,issuer=True,private=True))==issuer and issuer['signing_key_file']==str(self.final_key)
              and isinstance(issuer['after_merge'],list) and all(isinstance(c,str) for c in issuer['after_merge']), 'issuer_changed')
        return issuer['after_merge']

    def install_node(self, source=None):
        if not os.path.lexists(self.node):
            check(source is not None,'node_source_required')
            fd=os.open(source,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
            with os.fdopen(fd,'rb') as stream:
                check(stat.S_ISREG(os.fstat(fd).st_mode),'node_source_invalid')
                data=read_fd(stream,160*1024*1024)
            check(digest(data)==NODE_SHA,'node_digest_invalid')
            atomic(self.node,data,0o555)
        check(stat.S_IMODE(self.node.lstat().st_mode)==0o555,'node_mode_invalid')
        check(digest(self.read(self.node,limit=160*1024*1024))==NODE_SHA,'node_digest_invalid')
        node=str(self.node)
        run(['/usr/bin/codesign','--verify','--strict','-R='+REQUIREMENT,node])
        check(run(['/usr/bin/lipo','-archs',node])=='arm64','node_arch_invalid')
        libs=run(['/usr/bin/otool','-L',node]).splitlines()[1:]
        check(libs and all(re.fullmatch(r'\s*(?:/System/Library/|/usr/lib/)[^\s]+\s+\(.*\)',lib) for lib in libs),'node_library_invalid')
        check(run([node,'--version'])==VERSION,'node_version_invalid')

    def pub(self, key):
        script = ("const c=require('node:crypto'),fs=require('node:fs');const k=c.createPrivateKey(fs.readFileSync(0));"
                  "if(k.asymmetricKeyType!=='ed25519')process.exit(1);"
                  "process.stdout.write(c.createPublicKey(k).export({type:'spki',format:'pem'}))")
        return subprocess.check_output([str(self.node),'--no-addons','--no-global-search-paths','-e',script], input=key,
                                       cwd='/',env=ENV,stderr=subprocess.DEVNULL,timeout=10)

    def map_key(self, supplied):
        present = os.path.lexists(self.private)
        key = self.read(self.private,issuer=True,private=True,limit=16384) if present else supplied
        check(key is not None,'review_credential_required')
        pub=self.pub(key)
        check(supplied is None or self.pub(supplied)==pub,'credential_mapping_conflict')
        check(pub!=self.pub(self.read(self.final_key,issuer=True,private=True,limit=16384)),'review_signer_not_independent')
        if os.path.lexists(self.public):
            check(self.read(self.public)==pub,'review_public_mismatch')
        else:
            check(supplied is not None,'public_mapping_required')
            atomic(self.public,pub,0o644)
        if not present:
            atomic(self.private,key,0o600,self.qa)
        check(self.private.lstat().st_uid==self.qa and self.pub(self.read(self.private,issuer=True,private=True))==self.read(self.public),
              'credential_readback_failed')

    def remove_stale_socket(self):
        if not os.path.lexists(self.sock):
            return
        self.directory(self.sock.parent)
        s=self.sock.lstat()
        check(stat.S_ISSOCK(s.st_mode) and s.st_uid==self.owner,'socket_conflict')
        with socket.socket(socket.AF_UNIX) as probe:
            probe.settimeout(1)
            try:
                probe.connect(str(self.sock))
            except OSError as error:
                check(error.errno==errno.ECONNREFUSED,'socket_state_unconfirmed')
            else:
                raise ValueError('socket_still_active')
        after=self.sock.lstat()
        check((s.st_dev,s.st_ino)==(after.st_dev,after.st_ino),'socket_changed')
        self.sock.unlink()

    def arguments(self, rev):
        return ['/usr/bin/env','-i','HOME=/var/empty','PATH=/usr/bin:/bin:/usr/sbin:/sbin','LANG=C',
                str(self.node),'--no-addons','--no-global-search-paths',str(self.releases/rev/(MODULE+'poteto-qa-registrar-service.mjs'))]

    def plist_bytes(self, rev):
        return plistlib.dumps({'Label':LABEL,'ProgramArguments':self.arguments(rev),'WorkingDirectory':'/',
            'UserName':'root','RunAtLoad':True,'KeepAlive':True,'ThrottleInterval':10,'Umask':0o077})

    def snapshot(self, file):
        return optional(self.read(file)) if os.path.lexists(file) else None

    def restore(self, file, encoded, mode):
        if self.snapshot(file)==encoded:
            return
        if encoded is None:
            file.unlink()
        else:
            atomic(file,base64.b64decode(encoded,validate=True),mode)

    def journal(self, rev):
        check(bool(SAFE_SHA.fullmatch(rev)),'revision_invalid')
        return self.state/(rev+'.json')

    def rollback(self, rev):
        file=self.journal(rev)
        tx=json.loads(self.read(file))
        check(tx['release']==rev,'journal_identity_invalid')
        for path,key in [(self.plist,'plist'),(self.settings,'settings')]:
            check(self.snapshot(path) in (tx['old'][key],tx['target'][key]),'rollback_configuration_changed')
        if tx['phase']=='rolled_back':
            check(self.snapshot(self.plist)==tx['old']['plist'] and self.snapshot(self.settings)==tx['old']['settings']
                  and self.ctl.loaded()==tx['old']['running'],'rollback_readback_changed')
            return
        self.ctl.stop(self)
        self.restore(self.settings,tx['old']['settings'],0o644)
        self.restore(self.plist,tx['old']['plist'],0o644)
        if tx['old']['running']:
            previous=tx['old']['release']
            self.authorized(previous)
            self.ctl.start(self)
            check(self.ctl.ready(self,previous),'rollback_start_unconfirmed')
        tx['phase']='rolled_back'
        atomic(file,packed(tx),0o600)

    def deploy(self, rev):
        after=self.authorized(rev)
        file=self.journal(rev)
        target={'plist':optional(self.plist_bytes(rev)), 'settings':optional(packed({'release':rev,'after_merge':after}))}
        current={'plist':self.snapshot(self.plist),'settings':self.snapshot(self.settings)}
        if os.path.lexists(file):
            tx=json.loads(self.read(file))
            check(tx['release']==rev and tx['target']==target and all(current[k] in (target[k],tx['old'][k]) for k in target),
                  'transaction_identity_changed')
            if current==target and self.ctl.loaded() and self.ctl.ready(self,rev):
                tx['phase']='applied'
                atomic(file,packed(tx),0o600)
                return
        else:
            oldrev=None
            running=self.ctl.loaded()
            if current['settings'] is not None:
                oldrev=json.loads(base64.b64decode(current['settings']))['release']
                check(SAFE_SHA.fullmatch(oldrev) and current['plist']==optional(self.plist_bytes(oldrev)),'incumbent_unknown')
            else:
                check(current['plist'] is None and not running,'incumbent_unknown')
            tx={'release':rev,'phase':'prepared','target':target,'old':{**current,'running':running,'release':oldrev}}
        tx['phase']='prepared'
        atomic(file,packed(tx),0o600)
        try:
            self.ctl.stop(self)
            self.authorized(rev)
            self.restore(self.settings,target['settings'],0o644)
            self.restore(self.plist,target['plist'],0o644)
            self.ctl.start(self)
            check(self.ctl.ready(self,rev),'start_unconfirmed')
            self.authorized(rev)
            tx['phase']='applied'
            atomic(file,packed(tx),0o600)
        except Exception:
            self.rollback(rev)
            raise


def main():
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('action',choices=['preflight','apply','rollback','status'])
    cli.add_argument('revision',type=str)
    cli.add_argument('--node-source',type=Path)
    cli.add_argument('--review-key-stdin',action='store_true')
    args=cli.parse_args()
    check(sys.platform=='darwin' and os.getuid()==0 and sys.flags.isolated,'protected_operator_required')
    host=Host()
    operator=host.read(Path(__file__).absolute())
    check(bool(SAFE_SHA.fullmatch(args.revision)),'revision_invalid')
    if args.action!='status':
        signed_path=MODULE+'install-poteto-qa-registrar.py'
        manifest=host.source_manifest(args.revision)
        check(manifest['revision']==args.revision and manifest['source_sha256_by_path'].get(signed_path)==digest(operator)
              and host.read(host.releases/args.revision/signed_path)==operator,'operator_release_mismatch')
    check(args.action=='apply' or not (args.node_source or args.review_key_stdin),'unexpected_provisioning')
    if args.action=='status':
        print(json.dumps({'revision':args.revision,'service_loaded':host.ctl.loaded(),
                          'ready':host.ctl.ready(host,args.revision) if host.ctl.loaded() else False}))
        return
    if args.action=='apply':
        if not os.path.lexists(host.combined/args.revision):
            host.authorized(args.revision)
        host.layout()
    host.directory(host.state)
    fd=os.open(host.state,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX)
        if args.action=='rollback':
            host.install_node()
            host.rollback(args.revision)
        else:
            host.install_node(args.node_source)
            host.authorized(args.revision)
            host.map_key(read_fd(sys.stdin.buffer,16384) if args.review_key_stdin else None)
            host.stage_outbox_directory(create=args.action=='apply')
            if args.action=='apply':
                host.deploy(args.revision)
        print(json.dumps({'operation':args.action,'revision':args.revision,'confirmed':True}))
    finally:
        os.close(fd)

if __name__=='__main__':
    try:
        main()
    except Exception as exc:
        detail=str(exc)
        print(detail if re.fullmatch('[a-z_]+',detail) else 'registrar_operation_unconfirmed',file=sys.stderr)
        sys.exit(1)
