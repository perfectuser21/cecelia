import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import socket
import subprocess
import tempfile
import unittest
import uuid
from unittest.mock import patch

module = importlib.util.spec_from_file_location('registrar', Path(__file__).with_name('install-poteto-qa-registrar.py'))
op = importlib.util.module_from_spec(module)
module.loader.exec_module(op)
R = 'a'*40
OLD = 'b'*40

class RegistrarTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.host = op.Host(self.root, owner=os.getuid(), qa=os.getuid())
        self.host.ctl = FakeService()
        self.host.node = Path(os.environ['TEST_NODE'])
        self.host.layout()
        self.config = self.host.config
        self.config.mkdir(parents=True, exist_ok=True)
        self.host.plist.parent.mkdir(parents=True, exist_ok=True)
        self.seed(R, OLD)
    def put(self, f, contents, mode=0o600):
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(contents if isinstance(contents, bytes) else json.dumps(contents).encode())
        f.chmod(mode)
    def seed(self, rev, old):
        root=self.host.releases/rev
        prev=self.host.releases/old/'staging/issuer.json'
        issuer={'probe_profile':str(prev.with_name('probe.json')), 'after_merge':['原发版后的验收'], 'signing_key_file':str(self.host.final_key)}
        self.put(prev,issuer)
        before=prev.read_bytes()
        issuer['probe_profile']=str(root/'staging/probe.json')
        self.put(root/'staging/issuer.json',issuer)
        self.put(root/'SOURCE_REVISION',(rev+'\n').encode())
        names=[op.MODULE+n for n in ('poteto-qa-registrar-service.mjs','poteto-qa-registrar-replay.mjs','qa-author-contract.cjs')]
        for name in names:self.put(root/name,b'// official release bytes')
        source={n:op.digest((root/n).read_bytes()) for n in names}
        proof=self.host.authority/rev
        self.put(proof/'source-and-incumbent.json',{'revision':rev,'source_sha256_by_path':source,'issuer':{'incumbent':str(prev),'target':str(root/'staging/issuer.json'),'replace_only':{'probe_profile':issuer['probe_profile']}},
            'preserved_input_sha256':{str(prev):op.digest(before)}})
        self.put(proof/'IDENTITY.json',{'revision':rev,'pr':320,'run':123,'version':'1.2.3'})
        active={'release':str(root/'launcher'),'launcher':str(root/'launcher/run-poteto-qa')}
        self.put(self.config/'poteto-qa-launcher.json',active)
        self.put(proof/'expected-launcher-profile.json',active)
        snapshot=(self.config/'poteto-qa-launcher.json').stat()
        self.put(proof/'transaction.json',{'written':{'inode':snapshot.st_ino,'dev':snapshot.st_dev,'gid':snapshot.st_gid},'revision':rev,'phase':'candidate_active','target':{'sha':op.digest((self.config/'poteto-qa-launcher.json').read_bytes())},
              'resumeFrom':'candidate_held','restartIntent':{'rollback':False},'heldBoot':'one','resumedBoot':'two'})
    def combined(self, role='fleetQaCases'):
        qa=self.host.authority/R
        for name in ('transaction.json','IDENTITY.json'):
            (qa/name).unlink()
        directory=qa.parent.parent/'pstack-combined-rollout'/R
        for name in ('rollout','ports','transaction','cas','stage-contract','stage-pins','identity'):
            self.put(directory/(name+'.cjs'), b'// trusted transaction module', 0o444)
        profile=self.config/'poteto-qa-launcher.json'
        stamp=profile.stat()
        source={'release':R,'version':'1.445.483','brainSha':R,'brainVersion':'1.445.483','tree':'c'*40,'run':123}
        contract=qa/'source-and-incumbent.json'
        self.put(contract,{**json.loads(contract.read_bytes()),'tree':source['tree']})
        checks=('source-and-incumbent.json','expected-launcher-profile.json')
        inventory=''.join(op.digest((qa/name).read_bytes())+'  contract/'+name+'\n' for name in checks).encode()
        self.put(qa/'SHA256SUMS',inventory)
        bundle=op.digest(inventory)
        self.put(qa/'APPROVED-SHA256SUMS',(bundle+'\n').encode())
        pins={k:op.digest(k.encode()) for k in ['codingHttp','codingRunner','codingPoteto',role,'launcher','runner']}
        pins['qa']=op.digest(profile.read_bytes())
        plan={'revision':R,'version':source['version'],'tree':source['tree'],'scope':'APPROVED-EXACT-MAIN','qaBundle':bundle,
              'members':{k:{'after':v} for k,v in pins.items()}}
        plan['members']['qa']['destination']=str(profile)
        self.put(directory/'plan.json',plan)
        steps={k:{'sha':v} for k,v in pins.items()}
        steps['qa']['stamp']={'inode':stamp.st_ino,'device':stamp.st_dev,'uid':stamp.st_uid,'gid':stamp.st_gid,'mode':stamp.st_mode}
        tx={'phase':'candidate_active','resumeFrom':'candidate_held','source':source,'after':pins,'steps':{'apply':steps},
            **{k:str(uuid.uuid4()) for k in ('owner','initialBoot','heldBoot','activeBoot')}}
        self.put(directory/'transaction.json',tx)
        att={k:tx[k] for k in ('phase','source','owner','heldBoot','activeBoot')}
        return directory, {**att,'draining':False,'pinnedMembers':pins}

    def test_stage_outbox_preserves_signed_completions_and_refuses_unprotected_paths(self):
        self.host.stage_outbox_directory(create=True)
        self.assertEqual(self.host.stage_outbox.stat().st_uid, self.host.qa)
        self.assertEqual(self.host.stage_outbox.stat().st_mode & 0o777, 0o700)
        entry = self.host.stage_outbox/'record'
        entry.write_bytes(b'original signed bytes')
        self.host.stage_outbox_directory(create=True)
        self.host.stage_outbox_directory()
        self.assertEqual(entry.read_bytes(), b'original signed bytes')
        self.host.stage_outbox.chmod(0o770)
        with self.assertRaisesRegex(ValueError, 'stage_outbox_unprotected'):
            self.host.stage_outbox_directory(create=True)
        self.host.stage_outbox.rename(self.host.stage_outbox.with_name('real-outbox'))
        self.host.stage_outbox.symlink_to(self.host.stage_outbox.with_name('real-outbox'))
        with self.assertRaises(OSError):
            self.host.stage_outbox_directory(create=True)

    def test_combined_without_single_qa_transaction(self):
        directory,att=self.combined()
        with patch.object(self.host,'attest_combined',return_value=att,create=True) as attest:
            self.assertEqual(self.host.authorized(R),['原发版后的验收'])
            attest.assert_called_once_with(directory)

    def test_combined_only_invokes_readonly_attestation(self):
        directory,att=self.combined()
        (directory/'rollout.cjs').unlink()
        self.put(directory/'rollout.cjs',
            ("const assert=require('node:assert/strict');"
             "assert.deepEqual(process.argv.slice(2),['attest']);"
             "assert(process.execArgv.includes('--no-addons'));"
             "assert(process.execArgv.includes('--no-global-search-paths'));"
             "console.log("+json.dumps(json.dumps(att))+");").encode(),0o444)
        with patch.object(self.host,'install_node') as runtime:
            self.assertEqual(self.host.authorized(R),['原发版后的验收'])
            runtime.assert_called_once_with()
            (directory/'rollout.cjs').unlink()
            self.put(directory/'rollout.cjs',b'process.exit(1)',0o444)
            with self.assertRaises(subprocess.CalledProcessError):self.host.authorized(R)
            (directory/'rollout.cjs').chmod(0o666)
            with self.assertRaisesRegex(ValueError,'file_unprotected'):self.host.authorized(R)

    def test_combined_previous_member_set(self):
        _,att=self.combined('fleetRepositories')
        with patch.object(self.host,'attest_combined',return_value=att,create=True):
            self.assertEqual(self.host.authorized(R),['原发版后的验收'])

    def test_combined_does_not_treat_a_malformed_schema_as_a_legacy_plan(self):
        directory, att = self.combined()
        plan_path = directory/'plan.json'
        plan = json.loads(plan_path.read_bytes())
        plan['member_schema'] = None
        self.put(plan_path, plan)
        with patch.object(self.host, 'attest_combined', return_value=att, create=True):
            with self.assertRaisesRegex(ValueError, 'combined_members_changed'):
                self.host.authorized(R)

    def test_combined_accepts_the_exact_declared_nine_member_plan(self):
        directory, att = self.combined()
        plan_path, tx_path = directory/'plan.json', directory/'transaction.json'
        plan, tx = [json.loads(item.read_bytes()) for item in (plan_path, tx_path)]
        host_lib = self.host.combined.parent
        config = self.host.config
        resources = host_lib/'fleet-worker'
        targets = {
            'codingHttp': resources/'coding-http.cjs', 'codingRunner': resources/'coding-runner.cjs',
            'qaContract': resources/'qa-author-contract.cjs', 'investigation': resources/'managed-investigation.cjs',
            'localResourceAdmission': resources/'local-resource-admission.cjs',
            'launcher': config/'coding-launcher.json', 'runner': config/'poteto-runner.json',
            'researchAdmission': host_lib/'managed-investigation-releases'/'admissions'/(R+'.json'),
            'qa': config/'poteto-qa-launcher.json',
        }
        pins = {key: op.digest(str(path).encode()) for key,path in targets.items()}
        pins['qa'] = att['pinnedMembers']['qa']
        plan['member_schema'] = 'poteto-combined-members/v1'
        plan['members'] = {key: {'after': pins[key], 'destination': str(path)} for key,path in targets.items()}
        steps = {key: {'sha': value} for key,value in pins.items()}
        steps['qa'] = tx['steps']['apply']['qa']
        tx['after'], tx['steps']['apply'], att['pinnedMembers'] = pins, steps, pins
        self.put(plan_path, plan)
        self.put(tx_path, tx)
        with patch.object(self.host, 'attest_combined', return_value=att, create=True):
            self.assertEqual(self.host.authorized(R), ['原发版后的验收'])
            for changed in ('missing', 'extra', 'replacement'):
                altered = dict(pins)
                if changed == 'missing': altered.pop('localResourceAdmission')
                elif changed == 'extra': altered['other'] = 'e'*64
                else: altered['localResourceAdmission'] = 'e'*64
                att['pinnedMembers'] = altered
                with self.subTest(changed=changed), self.assertRaisesRegex(ValueError, 'combined_members_changed'):
                    self.host.authorized(R)
            att['pinnedMembers'] = pins
            plan['members']['localResourceAdmission']['destination'] = str(resources/'foreign.cjs')
            self.put(plan_path, plan)
            with self.assertRaisesRegex(ValueError, 'combined_members_changed'):
                self.host.authorized(R)

    def test_combined_rejects_unconfirmed_activation(self):
        directory,att=self.combined()
        with patch.object(self.host,'attest_combined',return_value=att,create=True):
            txfile=directory/'transaction.json'
            tx=json.loads(txfile.read_bytes())
            for path,value in [(('phase',),'candidate_held'),(('source','brainSha'),OLD),
                               (('steps','apply','qa','stamp','inode'),1),(('after','codingHttp'),'0'*64)]:
                changed=json.loads(json.dumps(tx));target=changed
                for name in path[:-1]:target=target[name]
                target[path[-1]]=value
                self.put(txfile,changed)
                with self.subTest(path=path),self.assertRaises(ValueError):
                    self.host.authorized(R)
            self.put(txfile,tx)
            for key,value in [('draining',True),('activeBoot',tx['heldBoot']),('pinnedMembers',{'qa':tx['after']['qa']})]:
                original=att[key];att[key]=value
                with self.subTest(key=key),self.assertRaises(ValueError):
                    self.host.authorized(R)
                att[key]=original
            manifest=self.host.authority/R/'source-and-incumbent.json'
            self.put(manifest,manifest.read_bytes()+b' ')
            with self.assertRaises(ValueError):self.host.authorized(R)

    def test_install_rollback(self):
        self.assertEqual(self.host.authorized(R),['原发版后的验收'])
        self.host.deploy(R)
        self.assertTrue(self.host.ctl.loaded())
        self.assertEqual(json.loads(self.host.settings.read_bytes()),{'release':R,'after_merge':['原发版后的验收']})
        args=plistlib.loads(self.host.plist.read_bytes())['ProgramArguments']
        self.assertEqual(args[:2],['/usr/bin/env','-i'])
        self.assertIn(str(self.host.node),args)
        self.host.deploy(R)
        self.assertEqual(self.host.ctl.starts,1)
        self.host.rollback(R)
        self.assertFalse(self.host.ctl.loaded())
        self.assertFalse(self.host.settings.exists())
        self.assertFalse(self.host.plist.exists())
        self.host.rollback(R)
    def test_partial_launch_recovery(self):
        self.host.ctl.fail=True
        with self.assertRaises(Exception):self.host.deploy(R)
        self.assertFalse(self.host.plist.exists())
        self.assertFalse(self.host.settings.exists())
        self.host.ctl.fail=False
        self.host.deploy(R)
        self.assertTrue(self.host.ctl.loaded())
    def test_reject_drift(self):
        root=self.host.releases/R
        self.put(root/'staging/issuer.json',{'after_merge':['forged']})
        with self.assertRaises(Exception):self.host.authorized(R)
        self.seed(R,OLD)
        self.put(root/op.MODULE/'poteto-qa-registrar-service.mjs',b'changed')
        with self.assertRaises(Exception):self.host.authorized(R)
        self.seed(R,OLD)
        with self.assertRaises(Exception):self.host.authorized(OLD)
        self.put(self.host.authority/R/'transaction.json',{'revision':R,'phase':'held'})
        with self.assertRaises(Exception):self.host.deploy(R)
        self.assertEqual(self.host.ctl.starts,0)
    def test_pointer_conflict(self):
        self.host.deploy(R)
        self.put(self.host.settings,{'release':'other'})
        with self.assertRaises(Exception):self.host.rollback(R)
        self.assertTrue(self.host.ctl.loaded())
    def test_previous_release_rollback(self):
        self.seed(OLD,'c'*40)
        self.host.deploy(OLD)
        prior=self.host.plist.read_bytes(),self.host.settings.read_bytes()
        self.seed(R,OLD)
        self.host.deploy(R)
        with self.assertRaises(Exception):self.host.rollback(R)
        self.assertFalse(self.host.ctl.loaded())
        self.seed(OLD,'c'*40)
        self.host.rollback(R)
        self.assertTrue(self.host.ctl.loaded())
        self.assertEqual((self.host.plist.read_bytes(),self.host.settings.read_bytes()),prior)
    def test_socket_cleanup(self):
        self.host.sock=self.root/'registrar.sock'
        sock=socket.socket(socket.AF_UNIX)
        with sock:
            sock.bind(str(self.host.sock))
            sock.listen(2)
            with self.assertRaises(Exception):self.host.remove_stale_socket()
            self.assertTrue(self.host.sock.exists())
        self.host.remove_stale_socket()
        self.assertFalse(self.host.sock.exists())
        self.put(self.host.sock,b'not a socket')
        with self.assertRaises(Exception):self.host.remove_stale_socket()
        self.assertEqual(self.host.sock.read_bytes(),b'not a socket')
    def test_incumbent_receipt_inode(self):
        file=self.config/'poteto-qa-launcher.json'
        replacement=file.with_name('alternate')
        self.put(replacement,file.read_bytes())
        replacement.replace(file)
        with self.assertRaises(Exception):self.host.authorized(R)
    def test_native_verification(self):
        source=self.root/'operator-node'; source.write_bytes(b'fixture')
        calls=[]
        def run(args):
            calls.append(args)
            if args[0]=='/usr/bin/otool':return str(self.host.node)+':\n\t/usr/lib/libSystem.B.dylib (compatibility version 1)\n'
            if args[0]=='/usr/bin/lipo':return 'arm64'
            if args[0]==str(self.host.node):return op.VERSION
            return ''
        self.host.node=self.host.state/'node'
        with patch.object(op,'NODE_SHA',op.digest(b'fixture')),patch.object(op,'run',side_effect=run):
            self.host.install_node(source)
            self.assertEqual([x[0] for x in calls],['/usr/bin/codesign','/usr/bin/lipo','/usr/bin/otool',str(self.host.node)])
            self.assertNotIn(str(source),[str(v) for c in calls for v in c])
            self.host.node.chmod(0o4755)
            with self.assertRaises(Exception):self.host.install_node()
        self.host.node.unlink()
        with self.assertRaises(Exception):self.host.install_node(source)
        self.assertFalse(self.host.node.exists())
    def test_keys(self):
        node=str(self.host.node)
        gen="process.stdout.write(require('node:crypto').generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}))"
        genkey=lambda:subprocess.check_output([node,'-e',gen])
        review=genkey(); final=genkey(); self.put(self.host.final_key,final)
        with self.assertRaises(Exception):self.host.map_key(final)
        self.assertFalse(self.host.private.exists())
        self.host.map_key(review)
        self.host.map_key(None)
        self.assertEqual(self.host.private.stat().st_mode & 0o777,0o600)
        pub=self.host.public.read_bytes()
        with self.assertRaises(Exception):self.host.map_key(genkey())
        self.put(self.host.public,pub.replace(b'PUBLIC',b'OTHER'))
        with self.assertRaises(Exception):self.host.map_key(None)
class FakeService:
    def __init__(self):self.active=False;self.starts=0;self.fail=False
    def loaded(self):return self.active
    def start(self,host):
        if self.fail:raise ValueError('fault')
        self.active=True;self.starts+=1
    def stop(self,host):self.active=False
    def ready(self,host,rev):return self.active
if __name__=='__main__':unittest.main()
