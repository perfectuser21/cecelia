"""Test the release controller against isolated storage, Docker and archive boundaries."""
from contextlib import ExitStack, nullcontext
import hashlib
import importlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace




class StorageWitness(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Source registration supplies an immutable git object. Central QA instead
        # mounts its already verified base or candidate tree at the working directory.
        repo = os.environ.get("TOONFLOW_WITNESS_REPO")
        if repo:
            ref = os.environ.get("TOONFLOW_WITNESS_REF") or os.environ["SOURCE_SHA"]
            if not re.fullmatch(r"[0-9a-f]{40}", ref):
                raise ValueError("Invalid witness revision")
            source = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
            bundle = subprocess.check_output(["git", "archive", ref, "deploy/delivery"], cwd=repo)
            with tarfile.open(fileobj=io.BytesIO(bundle)) as tar:
                tar.extractall(source, filter="data")
        else:
            source = Path.cwd()
        cls.modules = (source / "deploy" / "delivery").resolve()
        if not (cls.modules / "releaseHost.py").is_file():
            raise OSError("Toonflow delivery checkout unavailable")
        cls.enterClassContext(patch.object(sys, "path", [str(cls.modules), *sys.path]))

    def load(self, name):
        if not (self.modules / (name + ".py")).is_file():
            self.fail(name + " capability absent")
        module = importlib.import_module(name)
        self.assertEqual(Path(module.__file__).resolve().parent, self.modules)
        return module

    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.patches = self.enterContext(ExitStack())

    def replace(self, obj, name, value):
        self.patches.enter_context(patch.object(obj, name, value))

    def test_live_capacity_deficit(self):
        self.verify_capacity(0, False)

    def test_live_capacity_available(self):
        self.verify_capacity(8 * 1024**3, True)

    def verify_capacity(self, free_bytes, allowed):
        host = self.load("releaseHost")
        volume = self.load("volumeSnapshot")
        config_path = self.tmp / "config"
        volume_file = self.tmp / "live.ext4"
        volume_file.write_bytes(b"fixture")
        config = dict(environment="staging", publicOrigin=host.publicOrigins["staging"],
                      quotaHelperSha256=hashlib.sha256(volume_file.read_bytes()).hexdigest(),
                      stateDirectory=str(self.tmp), volumeImage=str(volume_file),
                      backupDirectory=str(self.tmp), backupCapsuleBytes=1024**3,
                      container="canvas", service="canvas.service")
        for key in ("quotaHelper", "businessConfig", "businessVerifier", "backupCommand",
                    "restoreVerifier", "switchCommand", "readinessCommand", "dataDirectory"):
            config[key] = str(volume_file)
        config_path.write_text(json.dumps(config))
        (self.tmp / "identity.json").write_text(json.dumps({"environment": "staging"}))
        payload = dict(environment="staging", sourceSha="c" * 40, runId="17", runAttempt="1",
                       image="ghcr.io/perfectuser21/zenithjoy-toonflow@sha256:" + "f" * 64,
                       transfer=dict(key="fixture", sha256="a" * 64, bytes=1024))
        self.replace(host, "configPath", config_path)
        self.replace(host, "os", SimpleNamespace(geteuid=lambda: 0))
        self.replace(host.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(json.dumps(payload).encode())))
        self.replace(host, "rootFile", lambda path, **_: path)
        self.replace(host, "rootJson", lambda *a, **kw: config)
        for name in ("requireQuotaVolume", "validateCosTransfer", "validateBusinessConfig", "validateGenerationConfig"):
            self.replace(host, name, lambda *a: None)
        self.replace(host, "inspect", lambda _: {"State": {"Running": True}})
        self.replace(host, "run", lambda *a: "/usr/bin/docker start -a canvas")
        self.replace(volume.os, "statvfs", lambda _: SimpleNamespace(f_bavail=free_bytes, f_frsize=1))
        class TransferStarted(Exception):
            pass
        def transfer(*_):
            raise TransferStarted
        self.replace(host, "ensureImage", transfer)
        try:
            host.main()
        except TransferStarted:
            self.assertTrue(allowed, "transfer started before rejecting low space")
        except RuntimeError as error:
            self.assertFalse(allowed)
            self.assertIn("备份空间不足", str(error))
        else:
            self.fail("deployment neither rejected nor transferred the candidate")
        assert not (self.tmp / "17-1.json").exists()


    def test_unreadable_archive_cannot_commit_retirement(self):
        retention = self.load("releaseImageRetention")
        request = {"image": "fixture", "runId": "7", "runAttempt": "1"}
        target = ("canvas-before-6-1", {"Image": "old-image", "Id": "old-container"}, request)
        docker_calls = []
        def docker(*args):
            docker_calls.append(args)
            assert args == ("docker", "ps", "-a", "--format", "{{.Names}}")
            return "canvas\ncanvas-before-7-1\ncanvas-before-6-1"
        self.replace(retention, "command", docker)
        self.replace(retention, "inspect", lambda name: {"Image": name})
        self.replace(retention, "candidates", lambda *_: iter([target]))
        self.replace(retention, "pinnedImages", lambda _: set())
        self.replace(retention, "privateDirectory", lambda _: self.tmp)
        self.replace(retention, "exportCommand", lambda *_: ["fixture-export"])
        self.replace(retention, "boundedArchive", lambda _, f, limit: f.write_bytes(b"test export"))
        self.replace(retention, "verifyArchive", lambda *args: None)
        events = []
        def upload(path, receipt):
            assert receipt["capsuleSha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
            events.append("upload")
        def readback(_):
            events.append("readback")
            raise OSError("archive unavailable")
        def write_receipt(*_):
            self.fail("unverified archive became a durable removal instruction")
        with self.assertRaisesRegex(OSError, "archive unavailable"):
            retention.archiveOne(dict(stateDirectory=self.tmp, container="canvas"),
                                 SimpleNamespace(upload=upload, verify=readback),
                                 lambda c: ("7", {"7": {"request": request}}),
                                 lambda path: nullcontext(), write_receipt)
        assert docker_calls and events == ["upload", "readback"]
        assert not list(self.tmp.glob("retiredImageReceipt-*"))


    def test_missing_worker_image_stays_pinned_and_docker_outage_propagates(self):
        retention = self.load("releaseImageRetention")
        pin = "sha256:" + "e" * 64
        env_file = self.tmp / "worker.env"
        env_file.write_text(f"TOONFLOW_TRIM_IMAGE={pin}\n")
        self.replace(retention, "rootFile", lambda path, **_: path)
        message = f"Error response from daemon: No such image: {pin}"
        def inspect(*args):
            assert args == ("docker", "image", "inspect", pin)
            raise subprocess.CalledProcessError(1, args, stderr=message)
        self.replace(retention, "command", inspect)
        config = {"releaseImageRetention": {"workerEnvironments": [env_file]}}
        assert retention.pinnedImages(config) == {pin}
        message = "Cannot connect to the Docker daemon"
        with self.assertRaises(subprocess.CalledProcessError):
            retention.pinnedImages(config)


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(StorageWitness)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(125 if result.errors else 1 if result.failures else 0)
