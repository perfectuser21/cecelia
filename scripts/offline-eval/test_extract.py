import hashlib
import json
from pathlib import Path
import tempfile
import unittest
import uuid

from extract import extract


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class ExtractTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / str(uuid.uuid4())
        self.path.mkdir()
        ids = dict(run_id=self.path.name, task_id=str(uuid.uuid4()))
        common = dict(**ids, definition_sha256="b" * 64)
        self.contract = dict(workflow="private", activities=[
            dict(key="start", order=1), dict(key="finish", order=2)])
        self.run = dict(**common, contract=self.contract)
        self.flow = dict(**ids, status="failed", evidence=[dict(ref="secret")],
                         deliveries=[dict(activity_key="finish", outputs={"a": "private"})])
        self.result = dict(**common, status="agent_exited", workflow_result=self.flow)

    def write(self):
        (self.path / "manifest.json").write_text(json.dumps(dict(run=self.run)))
        (self.path / "result.json").write_text(json.dumps(self.result))

    def test_exact_record(self):
        for status in ("failed", "completed", "unknown private status"):
            self.flow["status"] = status
            self.write()
            self.assertEqual(extract(self.path), dict(
                run=digest(self.path.name), workflow=digest("private"), version="b" * 64,
                expected=[digest("start"), digest("finish")], actual=[digest("finish")],
                outcome=status if status != "unknown private status" else "other",
                evidence_count=1))

    def test_identity_and_missing_fields(self):
        for obj in (self.run, self.result, self.flow, self.contract):
            for field in list(obj):
                if (obj is self.result and field == "status") or field in ("deliveries", "evidence"):
                    continue
                with self.subTest(field=field):
                    old = obj.pop(field)
                    self.write()
                    with self.assertRaises(ValueError):
                        extract(self.path)
                    if field in ("task_id", "run_id", "definition_sha256"):
                        obj[field] = "a" * 64 if field == "definition_sha256" else str(uuid.uuid4())
                        self.write()
                        with self.assertRaises(ValueError):
                            extract(self.path)
                    obj[field] = old

    def test_legacy_report_has_no_inferred_deliveries(self):
        del self.result["workflow_result"]
        self.result.update(business_pass=True, receipts=[{"activity_key": "start"}])
        for status in ("needs_review", "completed", "failed"):
            self.result["status"] = status
            self.write()
            record = extract(self.path)
            self.assertEqual(record["outcome"], status)
            self.assertEqual(record["actual"], [])
            self.assertEqual(record["evidence_count"], 0)
        self.result["task_id"] = "wrong"
        self.write()
        with self.assertRaises(ValueError):
            extract(self.path)

    def test_missing_delivery_and_evidence(self):
        self.flow["status"] = "needs_review"
        del self.flow["deliveries"]
        self.write()
        record = extract(self.path)
        self.assertEqual(record["outcome"], "needs_review")
        self.assertEqual(record["actual"], [])
        self.assertEqual(record["evidence_count"], 1)
        del self.flow["evidence"]
        self.write()
        self.assertEqual(extract(self.path)["evidence_count"], 0)

    def test_directory_and_version(self):
        for obj in (self.run, self.result, self.flow):
            obj["run_id"] = "wrong"
        self.write()
        with self.assertRaises(ValueError):
            extract(self.path)
        for obj in (self.run, self.result, self.flow):
            obj["run_id"] = self.path.name
        self.run["definition_sha256"] = self.result["definition_sha256"] = "private"
        self.write()
        with self.assertRaises(ValueError):
            extract(self.path)

    def test_files(self):
        with self.assertRaises(FileNotFoundError):
            extract(self.path)
        self.write()
        target = self.path / "result.json"
        other = target.rename(self.path / "other")
        target.symlink_to(other)
        with self.assertRaises(ValueError):
            extract(self.path)
        target.unlink()
        other.rename(target)
        moved = self.path.rename(self.path.parent / "moved")
        self.path.symlink_to(moved)
        with self.assertRaises(ValueError):
            extract(self.path)
        self.path.unlink()
        moved.rename(self.path)
        with target.open("ab") as stream:
            stream.write(b" " * (4 * 1024 * 1024))
        with self.assertRaises(ValueError):
            extract(self.path)
