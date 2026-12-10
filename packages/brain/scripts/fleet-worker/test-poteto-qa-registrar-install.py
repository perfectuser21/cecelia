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
