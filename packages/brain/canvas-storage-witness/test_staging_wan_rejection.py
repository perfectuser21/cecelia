"""Exercise the official staging recovery operator against a fixed Toonflow source."""

from hashlib import sha256
from io import BytesIO
import importlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
from unittest.mock import Mock

import pytest


@pytest.fixture(scope="module")
def releaseHost(tmp_path_factory):
    repository = Path(os.environ["TOONFLOW_WITNESS_REPO"]).resolve()
    revision = os.environ.get("TOONFLOW_WITNESS_REF") or os.environ["SOURCE_SHA"]
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("The witness requires one complete Toonflow Git commit or tree")
    archive = subprocess.check_output(
        ["git", "archive", "--format=tar", revision, "deploy/delivery"], cwd=repository,
    )
    source = tmp_path_factory.mktemp("toonflowReleaseSource")
    with tarfile.open(fileobj=BytesIO(archive), mode="r:") as bundle:
        bundle.extractall(path=source, filter="data")
    sys.path.insert(0, str(source / "deploy/delivery"))
    try:
        yield importlib.import_module("releaseHost")
    finally:
        sys.path.pop(0)


def writeJson(path, document):
    path.write_text(json.dumps(document), encoding="utf-8")


@pytest.mark.parametrize("variant", ["account-rejection", "unknown", "wrong-task", "production"])
def test_original_task_rejection_is_auditable(releaseHost, tmp_path, monkeypatch, variant):
    key = "47056302921-1"
    taskId = "ffe68f3b-b597-4e57-b364-81dc1bf98e3a"
    bootId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    environment = "production" if variant == "production" else "staging"
    origin = releaseHost.publicOrigins[environment]
    request = {"runId": "47056302921", "runAttempt": "1", "image": "candidate",
               "sourceSha": "b3e8b292f00a9bb5708a6093d3019f4c4456ee24", "environment": environment}
    backup = {"backupId": "1000000000000000000", "backupVerified": True,
              "restoreVerified": True, "quotaRestoreVerified": True}
    config = {"environment": environment, "publicOrigin": origin, "stateDirectory": str(tmp_path),
              "backupDirectory": str(tmp_path), "businessConfig": tmp_path / "business.json"}
    payload = {"directory": "/verified/workspace", "mediaType": "video",
               "providerId": "multiTenant", "modelId": "wan3.0-video-prime"}
    owner = {"userId": "fixture-owner"}
    message = ("阿里云请求失败（HTTP 400）：Access denied, please make sure your account is in good standing. "
               "For details, see: https://help.aliyun.com/zh/model-studio/error-code#overdue-payment")
    status = {"taskId": bootId if variant == "wrong-task" else taskId, "state": "interrupted", "resumable": False,
              "result": {"code": 500, "data": None, "message": "terminated" if variant == "unknown" else message}}
    journal = tmp_path / f"{key}.json"
    generation = tmp_path / f"generation-{key}.json"
    marker = tmp_path / f"rejected-{key}.json"
    (tmp_path / "release.lock").touch()
    (tmp_path / backup["backupId"]).mkdir()
    writeJson(tmp_path / backup["backupId"] / "receipt.json", backup)
    writeJson(config["businessConfig"], {"environment": environment, "publicOrigin": origin, "localOrigin": "local"})
    writeJson(tmp_path / "identity.json", {"environment": environment})
    writeJson(tmp_path / f"diagnostic-{key}.json", {"exit": 1})
    writeJson(journal, {"request": request, "phase": "verifying", "backup": backup})
    writeJson(generation, {"request": request, "taskId": taskId, "bootId": bootId,
                           "publicOrigin": origin, "phase": "submitted", "requestSha256": sha256(
                               json.dumps({**payload, "taskId": taskId}, sort_keys=True).encode()).hexdigest()})
    original = journal.read_bytes(), generation.read_bytes()

    client = Mock()
    client.request.return_value = [status]

    def rootJson(path, private=False):
        return config if path == releaseHost.configPath else json.loads(Path(path).read_bytes())

    # Replace host root, fixed runtime identity and remote transport with isolated fixtures.
    monkeypatch.setattr(releaseHost.os, "geteuid", lambda: 0)
    monkeypatch.setattr(releaseHost, "rootJson", rootJson)
    monkeypatch.setattr(releaseHost, "rootFile", Mock())
    monkeypatch.setattr(releaseHost, "validateBusinessConfig", Mock())
    monkeypatch.setattr(releaseHost, "validateGenerationConfig", lambda _: (payload, {}, owner))
    monkeypatch.setattr(releaseHost, "studioGenerationCase", lambda _: ({}, {}, {}))
    monkeypatch.setattr(releaseHost, "verifyContainer", Mock())
    monkeypatch.setattr(releaseHost, "verifyPublicCandidate", lambda *_: bootId)
    monkeypatch.setattr(releaseHost, "newPublicClient", lambda _: client)
    monkeypatch.setattr(releaseHost, "localClient", Mock())

    if variant == "account-rejection":
        releaseHost.rejectStagingVerification(key)
        rejection = json.loads(marker.read_bytes())
        assert rejection["result"] == "verificationRejected"
        assert rejection["transactionSha256"] == sha256(original[0]).hexdigest()
        assert rejection["backupId"] == backup["backupId"]
        assert rejection["tasks"] == [{"taskId": taskId, "case": "generation", "state": "submissionRejected"}]
        assert "receipt" not in rejection
        assert releaseHost.resolvedTransaction(tmp_path, journal, "staging")
        assert not releaseHost.resolvedTransaction(tmp_path, journal, "production")
    else:
        with pytest.raises(RuntimeError):
            releaseHost.rejectStagingVerification(key)
        assert not marker.exists()
        assert not releaseHost.resolvedTransaction(tmp_path, journal, environment)

    assert (journal.read_bytes(), generation.read_bytes()) == original
    if variant == "production":
        client.request.assert_not_called()
    else:
        client.login.assert_called_once_with(owner)
        client.request.assert_called_once_with("POST", "/api/ai/media/tasks/status", body={
            "directory": payload["directory"], "taskIds": [taskId], "resume": False, "readOnly": True,
        })
