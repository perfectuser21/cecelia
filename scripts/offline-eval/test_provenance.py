import json
import unittest
from copy import deepcopy
from pathlib import Path

from provenance import match_source, verify_history


class ProvenanceTest(unittest.TestCase):
    def setUp(self):
        self.data = json.loads(Path(__file__).with_name("history.json").read_text())
        self.reference = deepcopy(self.data["cases"][:3])

    def test_partition(self):
        self.assertEqual(verify_history(self.data, self.reference), 3)
        groups = self.data["origin"]
        for change in [{}, dict(groups, historical=[]), dict(groups, synthetic=[]),
                       dict(groups, synthetic=["failed"]),
                       dict(groups, synthetic=groups["synthetic"] + ["failed"]),
                       dict(groups, synthetic=groups["synthetic"] + ["empty"])]:
            with self.subTest(origin=change), self.assertRaises(ValueError):
                verify_history(dict(self.data, origin=change), self.reference)
        self.data["cases"].append(self.data["cases"][0])
        with self.assertRaises(ValueError):
            verify_history(self.data, self.reference)

    def test_changed_history_even_when_grade_unchanged(self):
        for field, value in [("count", True), ("identity_verified", 1), ("comment", "other")]:
            data = deepcopy(self.data)
            data["cases"][0]["facts"][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify_history(data, self.reference)

    def test_history_cannot_depend_on_synthetic_runs(self):
        for index, field in [(0, "recovery_from"), (2, "source")]:
            data = deepcopy(self.data)
            data["cases"][index]["facts"][field] = "failed"
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify_history(data, data["cases"][:3])

    def test_match_uses_links_among_similar_runs(self):
        recovered, empty, scored = deepcopy(self.reference)
        recovered["facts"]["recovery_from"] = "renamed"
        cases = [empty, scored, recovered, dict(empty, run="renamed")]
        self.assertEqual(match_source(cases, self.reference), 3)
        cases[-1]["evidence_count"] += 1
        with self.assertRaises(ValueError):
            match_source(cases, self.reference)

    def test_reject_inconsistent_or_collapsed_identifiers(self):
        for index, field, value in [(2, "workflow", "workflow1"), (1, "version", "version2"),
                                    (0, "actual", ["step3"] * 5)]:
            cases = deepcopy(self.reference)
            cases[index][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                match_source(cases, self.reference)
        self.data["cases"][2]["facts"]["comment"] = "unrelated"
        with self.assertRaises(ValueError):
            match_source(self.data["cases"][:3], self.reference)

    def test_other_workflow_does_not_require_a_three_run_chain(self):
        row = {"run": "origin", "facts": {}, "expected": ["a"], "actual": ["a"]}
        self.assertEqual(match_source([dict(row, run="alias")], [row]), 1)
