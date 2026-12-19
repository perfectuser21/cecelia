"""Independently verify failed backup retention on an exact Toonflow candidate."""

import importlib
import io
import json
import os
import re
import subprocess
import tarfile
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def retention(tmp_path, monkeypatch):
    repository = Path(os.environ["TOONFLOW_WITNESS_REPO"]).resolve()
    revision = os.environ.get("TOONFLOW_WITNESS_REF") or os.environ["SOURCE_SHA"]
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("Expected one complete Toonflow commit or tree")
    archive = subprocess.check_output(
        ["git", "archive", "--format=tar", revision, "deploy/delivery"], cwd=repository,
    )
    source = tmp_path / "source"
    source.mkdir()
    with tarfile.open(fileobj=io.BytesIO(archive)) as bundle:
        bundle.extractall(path=source, filter="data")
    monkeypatch.syspath_prepend(str(source / "deploy/delivery"))
    return importlib.import_module("stagingBackupRetention")


def test_failed_snapshot_waits_for_cloud_readback_and_keeps_current_rollback(retention, tmp_path, monkeypatch):
    root = tmp_path / "release"
    root.mkdir()
    payload = b"isolated failed backup bytes"
    latest = root / "11" / "capsule.ext4"
    failed = root / "22" / "capsule.ext4"
    for capsule in (latest, failed):
        capsule.parent.mkdir()
        capsule.write_bytes(payload)
    (root / "42-1.json").write_text(json.dumps({
        "request": {"environment": "staging", "runId": "42", "runAttempt": "1"},
        "phase": "backupFailedBeforeSwitch", "attemptedBackupId": "22",
    }))
    config = {"environment": "staging", "publicOrigin": retention.publicOrigins["staging"],
              "stateDirectory": root, "backupDirectory": root}
    monkeypatch.setattr(retention, "completedBackups", lambda _: ("11", {}))
    monkeypatch.setattr(retention, "rootJson", lambda path, **_: json.loads(path.read_bytes()))
    monkeypatch.setattr(retention, "rootFile", lambda path, **_: path)
    monkeypatch.setattr(retention, "command", lambda _: "")
    pointer = failed.parent / "failedColdArchive.json"

    def upload(capsule, receipt):
        assert capsule == failed
        assert capsule.read_bytes() == payload and receipt["backupId"] == "22"

    def verify(receipt):
        assert failed.read_bytes() == payload and not pointer.exists()
        return {"key": retention.archiveKey(receipt), "capsuleSha256": receipt["capsuleSha256"],
                "capsuleCapacityBytes": receipt["capsuleCapacityBytes"]}

    def unavailable(_):
        raise RuntimeError("isolated cloud readback missing")

    archive = SimpleNamespace(environment="staging", upload=upload, verify=unavailable)
    with pytest.raises(RuntimeError, match="cloud readback missing"):
        retention.run(config, archive)
    assert failed.read_bytes() == payload and not pointer.exists()

    archive.verify = verify
    assert retention.run(config, archive) == {"retiredBackups": [], "retiredFailedBackups": ["22"]}
    assert not failed.exists() and latest.read_bytes() == payload
    assert json.loads(pointer.read_bytes())["backupId"] == "22"
