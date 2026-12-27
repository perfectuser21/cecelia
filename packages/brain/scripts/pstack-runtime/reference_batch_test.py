import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[3] / "scripts/dev/worktree")]
import references
from accepted_cleanup import Protect


class ReferenceBatch(unittest.TestCase):
    def test_overlapping_close(self):
        self.run_batch(False)

    def test_unstable_batch(self):
        self.run_batch(True)

    def run_batch(self, unstable):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            with patch.dict(os.environ, HOME=str(base), CECELIA_REFERENCE_ROOTS=str(base / "extra")):
                a, b, c = trees = [base / "worktrees" / branch for branch in ("a", "b", "c")]
                state = base / ".local/state/pstack"
                for directory in [*trees, state, base / "extra"]:
                    directory.mkdir(mode=0o700, parents=True)
                previous = Path.cwd()
                os.chdir(state)
                self.addCleanup(os.chdir, previous)
                (a / "own").symlink_to(a)
                (a / "consumer").symlink_to(b / "missing")
                (base / "extra" / "user").symlink_to(c)
                entered, resume = threading.Event(), threading.Event()
                original = references.snapshot

                def observe(*args):
                    entered.set()
                    self.assertTrue(resume.wait(5))
                    result = original(*args)
                    if unstable and not (base / "extra" / "change").exists():
                        (base / "extra" / "change").symlink_to(a)
                    return result

                with patch.object(references, "snapshot", side_effect=observe) as scans, ThreadPoolExecutor(3) as pool:
                    first = pool.submit(references.check, trees, a, state)
                    self.assertTrue(entered.wait(5))
                    others = [pool.submit(references.check, trees, tree, state) for tree in (b, c)]
                    for _ in range(500):
                        if len(list(state.glob("references/request-*"))) == 3:
                            break
                        resume.wait(0.01)
                    resume.set()
                    if unstable:
                        with self.assertRaises(Protect):
                            first.result()
                    else:
                        first.result()
                    for other in others:
                        with self.assertRaises(Protect):
                            other.result()
                    self.assertEqual(scans.call_count, 2, "并发结单应共用一次双遍索引")
                    (base / "extra" / "late").symlink_to(a)
                    with self.assertRaises(Protect):
                        references.check(trees, a, state)
                    self.assertEqual(scans.call_count, 4, "新请求不得沿用历史结果")
                os.chdir(previous)


if __name__ == "__main__":
    unittest.main()
