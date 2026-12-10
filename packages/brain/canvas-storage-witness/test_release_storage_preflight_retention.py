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
        contexts = ExitStack()
        cls.addClassCleanup(contexts.close)
        repo = os.environ.get("TOONFLOW_WITNESS_REPO")
        if repo:
            ref = os.environ.get("TOONFLOW_WITNESS_REF") or os.environ["SOURCE_SHA"]
            if not re.fullmatch(r"[0-9a-f]{40}", ref):
                raise ValueError("Invalid witness revision")
            source = Path(contexts.enter_context(tempfile.TemporaryDirectory()))
            bundle = subprocess.check_output(["git", "archive", ref, "deploy/delivery"], cwd=repo)
            with tarfile.open(fileobj=io.BytesIO(bundle)) as tar:
                tar.extractall(source, filter="data")
        else:
            source = Path.cwd()
        cls.modules = (source / "deploy" / "delivery").resolve()
        if not (cls.modules / "releaseHost.py").is_file():
            raise OSError("Toonflow delivery checkout unavailable")
        contexts.enter_context(patch.object(sys, "path", [str(cls.modules), *sys.path]))

    def load(self, name):
        if not (self.modules / (name + ".py")).is_file():
            self.fail(name + " capability absent")
        module = importlib.import_module(name)
        self.assertEqual(Path(module.__file__).resolve().parent, self.modules)
        return module

    def setUp(self):
        self.patches = ExitStack()
        self.addCleanup(self.patches.close)
        self.tmp = Path(self.patches.enter_context(tempfile.TemporaryDirectory()))

    def replace(self, obj, name, value):
        self.patches.enter_context(patch.object(obj, name, value))

    def test_staging_capacity_deficit(self):
        self.verify_capacity("staging", 0, False)

    def test_staging_capacity_available(self):
        self.verify_capacity("staging", 8 * 1024**3, True)

    def test_production_capacity_deficit(self):
        self.verify_capacity("production", 0, False)

    def test_production_capacity_available(self):
        self.verify_capacity("production", 8 * 1024**3, True)

    def verify_capacity(self, environment, free_bytes, allowed):
        host = self.load("releaseHost")
        volume = self.load("volumeSnapshot")
        config_path = self.tmp / "config"
        volume_file = self.tmp / "live.ext4"
        volume_file.write_bytes(b"fixture")
        config = dict(environment=environment, publicOrigin=host.publicOrigins[environment],
                      quotaHelperSha256=hashlib.sha256(volume_file.read_bytes()).hexdigest(),
                      stateDirectory=str(self.tmp), volumeImage=str(volume_file),
                      backupDirectory=str(self.tmp), backupCapsuleBytes=1024**3,
                      container="canvas", service="canvas.service")
        for key in ("quotaHelper", "businessConfig", "businessVerifier", "backupCommand",
                    "restoreVerifier", "switchCommand", "readinessCommand", "dataDirectory"):
            config[key] = str(volume_file)
        config_path.write_text(json.dumps(config))
        (self.tmp / "identity.json").write_text(json.dumps({"environment": environment}))
        payload = dict(environment=environment, sourceSha="c" * 40, runId="17", runAttempt="1",
                       image="ghcr.io/perfectuser21/zenithjoy-toonflow@sha256:" + "f" * 64,
                       transfer=dict(key="aivideoReleases/" + "c" * 40 + "/17/1/image.oci",
                                     sha256="a" * 64, bytes=1024))
        witness_calls = []
        if environment == "production":
            config["stagingWitness"] = str(self.tmp / "staging-witness")
            policy = self.load("releasePolicy")
            staging = {**payload, "environment": "staging",
                       "publicOrigin": host.publicOrigins["staging"], "result": "passed",
                       "runningImage": payload["image"], "bootId": "00000000-0000-0000-0000-000000000001",
                       "businessMode": "tenant", "generationMediaType": "video",
                       "generationProfile": {"mediaType": "video", "providerId": "fixture", "modelId": "fixture"},
                       "predecessorImage": "previous", "backupId": "fixture",
                       "frameAnalysisNodeSha256": "d" * 64,
                       "passedJourneys": list(policy.requiredBusinessJourneys["staging"])}
            for key in ("businessVerified", "trimVerified", "generationVerified", "backupVerified",
                        "restoreVerified", "quotaRestoreVerified", "crossAccountIsolationVerified"):
                staging[key] = True
            payload["stagingReceipt"] = staging
            config_path.write_text(json.dumps(config))

        def run_command(argv, **kwargs):
            if argv == [config.get("stagingWitness")]:
                self.assertEqual(json.loads(kwargs["input"])["environment"], "production")
                witness_calls.append("staging")
                return json.dumps(staging)
            if argv[0] == "mountpoint":
                return ""
            self.assertEqual(argv[0], "systemctl")
            return "/usr/bin/docker start -a canvas"
        self.replace(host, "configPath", config_path)
        self.replace(host, "os", SimpleNamespace(geteuid=lambda: 0))
        self.replace(host.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(json.dumps(payload).encode())))
        self.replace(host, "rootFile", lambda path, **_: path)
        self.replace(host, "rootJson", lambda *a, **kw: config)
        for name in ("requireQuotaVolume", "validateCosTransfer", "validateBusinessConfig", "validateGenerationConfig"):
            self.replace(host, name, lambda *a: None)
        self.replace(host, "inspect", lambda _: {"State": {"Running": True}})
        self.replace(host, "run", run_command)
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
        self.assertEqual(witness_calls, ["staging"] if environment == "production" else [])
        assert not (self.tmp / "17-1.json").exists()


    def test_unreadable_archive_cannot_commit_retirement(self):
        self.verify_retirement(False)

    def test_verified_archive_commits_receipt_before_removing_container_and_image(self):
        self.verify_retirement(True)

    def verify_retirement(self, readable):
        retention = self.load("releaseImageRetention")
        request = {"image": "fixture", "runId": "7", "runAttempt": "1"}
        name = "canvas-before-6-1"
        old = {"Image": "old-image", "Id": "old-container", "Config": {},
               "HostConfig": {}, "Mounts": [], "NetworkSettings": {"Networks": {}},
               "State": {"Status": "exited"}}
        events = []
        receipt_file = self.tmp / ("retiredImageReceipt-" + name + ".json")
        remote_objects = {}

        def docker(*args):
            if args == ("docker", "ps", "-a", "--format", "{{.Names}}"):
                return f"canvas\ncanvas-before-7-1\n{name}"
            if args == ("docker", "image", "inspect", request["image"]):
                return json.dumps([{"Id": old["Image"]}])
            expected = {("docker", "container", "rm", old["Id"]): "remove-container",
                        ("docker", "image", "rm", request["image"]): "remove-image"}
            self.assertIn(args, expected)
            events.append(expected[args])
            return ""

        self.replace(retention, "command", docker)
        self.replace(retention, "inspect", lambda container: old if container == name else {"Image": container})
        self.replace(retention, "candidates", lambda *_: iter([(name, old, request)]))
        self.replace(retention, "pinnedImages", lambda _: set())
        self.replace(retention, "privateDirectory", lambda _: self.tmp)
        self.replace(retention, "rootJson", lambda path, **_: json.loads(path.read_text()))
        self.replace(retention, "exportCommand", lambda *_: ["fixture-export"])
        self.replace(retention, "boundedArchive", lambda _, f, limit: f.write_bytes(b"test export"))
        self.replace(retention, "verifyArchive", lambda *args: None)

        def upload(path, receipt):
            self.assertEqual(receipt["capsuleSha256"], hashlib.sha256(path.read_bytes()).hexdigest())
            remote_objects[receipt["capsuleSha256"]] = path.read_bytes()
            events.append("upload")

        def readback(receipt):
            events.append("readback")
            if not readable:
                raise OSError("archive unavailable")
            self.assertEqual(remote_objects[receipt["capsuleSha256"]], b"test export")
            return {"objectKey": "verified-fixture"}

        def write_receipt(path, data):
            self.assertEqual(path, receipt_file)
            self.assertEqual(data["imageArchive"]["objectKey"], "verified-fixture")
            self.assertEqual(data["imageArchive"]["imageId"], old["Image"])
            self.assertEqual(data["containerId"], old["Id"])
            events.append("retired" if data.get("retired") else "receipt")
            path.write_text(json.dumps(data))

        def retire():
            return retention.archiveOne(dict(stateDirectory=self.tmp, container="canvas"),
                                        SimpleNamespace(upload=upload, verify=readback),
                                        lambda c: ("7", {"7": {"request": request}}),
                                        lambda path: nullcontext(), write_receipt)

        if readable:
            self.assertEqual(retire(), [name])
            self.assertEqual(events, ["upload", "readback", "receipt", "remove-container", "remove-image", "retired"])
            self.assertTrue(json.loads(receipt_file.read_text())["retired"])
        else:
            with self.assertRaisesRegex(OSError, "archive unavailable"):
                retire()
            self.assertEqual(events, ["upload", "readback"])
            self.assertFalse(receipt_file.exists())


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
