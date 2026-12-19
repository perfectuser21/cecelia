import unittest
from replay import grade_all, compare


def sample(run="a", **changes):
    case = dict(run=run, workflow="w", version="v", expected=["1"], actual=["1"],
                outcome="completed", evidence_count=1,
                facts=dict(kind="collection", count=1, target=1, batch_match=True,
                           identity_verified=True, comment="c", source=run))
    return {**case, **changes}


class ReplayTest(unittest.TestCase):
    def test_missing_proof_and_incomplete_steps_cannot_pass(self):
        for change in [dict(facts={}), dict(actual=[]), dict(evidence_count=0),
                       dict(actual=["1","1"]), dict(expected=[], actual=[])]:
            self.assertNotEqual(grade_all([sample(**change)])["a"]["verdict"], "pass")

    def test_recovery_needs_failed_source_and_matching_workflow(self):
        failed = sample("before", outcome="failed", facts={}, version="older")
        recovered = sample()
        recovered["facts"]["recovery_from"] = "before"
        self.assertEqual(grade_all([failed, recovered])["a"]["path"], "recovery")
        failed["workflow"] = "other"
        self.assertNotEqual(grade_all([failed, recovered])["a"]["path"], "recovery")

    def test_handoff_needs_verified_parent_and_matching_comment(self):
        b = sample("b", facts=dict(sample()["facts"], kind="scoring"))
        self.assertEqual(grade_all([b, sample()])["b"]["verdict"], "pass")
        for a in [sample("other"), sample(outcome="failed"), sample(facts={})]:
            self.assertNotEqual(grade_all([b,a])["b"]["verdict"], "pass")
        b["facts"]["comment"] = "wrong"
        self.assertEqual(grade_all([sample(),b])["b"]["verdict"], "fail")

    def test_boundary_and_regression(self):
        a = sample()
        baseline = grade_all([a])
        self.assertEqual(baseline["a"]["verdict"], "pass")
        for count in [0, 2, True]:
            a["facts"]["count"] = count
            result = grade_all([a])
            self.assertEqual(result["a"]["path"], "boundary")
            self.assertTrue(compare(baseline,result))
        self.assertTrue(compare(baseline,{}))

    def test_agent_cannot_override_wrong_batch(self):
        a = sample()
        a["facts"]["batch_match"] = False
        self.assertEqual(grade_all([a])["a"]["verdict"], "fail")

    def test_review_is_neither_failure_nor_success(self):
        row = sample(outcome="needs_review")
        self.assertEqual(grade_all([row])["a"]["verdict"], "unknown")

    def test_default_history_replays_all_scenarios_read_only(self):
        import json
        import subprocess
        import sys
        from pathlib import Path

        program = Path(__file__).with_name("replay.py").resolve()
        history = program.with_name("history.json")
        before = history.read_bytes()
        report = json.loads(subprocess.check_output([sys.executable, "-B", str(program)]))
        self.assertEqual(history.read_bytes(), before)
        self.assertEqual(report["changed"], [])
        self.assertEqual(report["path"], {"happy": 1, "boundary": 1, "recovery": 1, "failure": 2})
        self.assertEqual(report["reason"]["identity_mismatch"], 1)
        self.assertEqual(report["reason"]["failed"], 1)

    def test_history_cannot_be_passed_off_as_an_unverified_snapshot(self):
        import json
        import tempfile
        from pathlib import Path
        from replay import replay

        source = Path(__file__).with_name("history.json")
        with tempfile.TemporaryDirectory() as tmp:
            copy = Path(tmp) / "history.json"
            for field in ("origin", "evidence_count"):
                data = json.loads(source.read_text())
                if field == "origin":
                    data["origin"]["historical"] = []
                else:
                    data["cases"][0]["evidence_count"] = 1
                copy.write_text(json.dumps(data))
                with self.assertRaises(ValueError):
                    replay(copy)
