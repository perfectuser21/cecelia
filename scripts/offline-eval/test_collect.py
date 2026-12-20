import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from collect import collect
from test_replay import sample


class CollectTest(unittest.TestCase):
    def test_archive_survives_purge_and_bad_inputs(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work) / "runs"
            state = Path(work) / "state"
            (root / "one").mkdir(parents=True)
            (root / "two").mkdir()
            def read(path):
                if path.name == "two":
                    raise ValueError("private text")
                return sample()

            with patch("collect.extract", read), patch("collect.observe", return_value={}):
                for _ in range(2):
                    report = collect(root, state)
                    self.assertEqual(report["invalid"], 1)
                    self.assertEqual(report["total"], 1)
                (root / "one").rmdir()
                self.assertEqual(collect(root, state)["total"], 1)
            dataset = state / "dataset.json"
            self.assertEqual(dataset.stat().st_mode & 0o777, 0o600)
            self.assertNotIn("private text", dataset.read_text())
            self.assertEqual(len(json.loads(dataset.read_text())["cases"]), 1)

    def test_regression_persists_until_proof_returns(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "runs"
            (root / "one").mkdir(parents=True)
            state = Path(tmp) / "archive"
            source = sample()["facts"]
            with patch("collect.extract", side_effect=lambda _: sample()), \
                    patch("collect.observe", side_effect=[source, {}, {}, source]):
                self.assertEqual([collect(root, state)["regressions"] for _ in range(4)],
                                 [0, 1, 1, 0])
