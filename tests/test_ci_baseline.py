#!/usr/bin/env python3

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CI = ROOT / "scripts" / "ci"
sys.path.insert(0, str(CI))



def run_py(script: str, args: list[str], env: dict | None = None, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
    if env is None:
        merged = {key: value for key, value in os.environ.items() if key != "NEEDS"}
    else:
        merged = env
    return subprocess.run(
        [sys.executable, str(CI / script), *args],
        cwd=cwd or ROOT,
        env=merged,
        text=True,
        capture_output=True,
        check=False,
    )


class GateStatusTest(unittest.TestCase):
    def gate(self, needs: dict) -> subprocess.CompletedProcess[str]:
        env = {key: value for key, value in __import__("os").environ.items()}
        env["NEEDS"] = json.dumps(needs)
        return run_py("gate_status.py", [], env=env)

    def test_success_and_skip_pass(self) -> None:
        result = self.gate(
            {
                "hygiene": {"result": "success", "outputs": {"note": "kept"}},
                "web": {"result": "skipped"},
                "source": "additive",
            }
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("gate ok", result.stdout)

    def test_failure_and_cancel_fail(self) -> None:
        failed = self.gate({"api": {"result": "failure"}, "web": {"result": "success"}})
        self.assertEqual(failed.returncode, 1)
        self.assertIn("api", failed.stderr)
        cancelled = self.gate({"python": {"result": "cancelled"}})
        self.assertEqual(cancelled.returncode, 1)
        self.assertIn("python", cancelled.stderr)

    def test_job_without_result_is_ignored(self) -> None:
        result = self.gate({"changes": {"result": "success"}, "note": {"detail": "additive"}})
        self.assertEqual(result.returncode, 0, result.stderr)


class BranchNameTest(unittest.TestCase):
    def test_prefixes(self) -> None:
        for name in (
            "feat/preview",
            "fix/nav-bar",
            "hotfix/outage",
            "chore/ci-baseline",
            "docs/railway",
            "refactor/run-01",
            "test/gate",
            "release/1",
        ):
            result = run_py("branch_name.py", [name])
            self.assertEqual(result.returncode, 0, name + result.stderr)

    def test_cursor_prefix_and_empty_fail(self) -> None:
        staging = run_py("branch_name.py", ["staging"])
        self.assertEqual(staging.returncode, 1)
        cursor = run_py("branch_name.py", ["cursor/ci-baseline-722a"])
        self.assertEqual(cursor.returncode, 1)
        empty = run_py("branch_name.py", [""])
        self.assertEqual(empty.returncode, 1)
        upper = run_py("branch_name.py", ["Feat/Nav"])
        self.assertEqual(upper.returncode, 1)


class SelectSuitesTest(unittest.TestCase):
    def test_subset_and_placeholder(self) -> None:
        flags = {"bani": "true", "hutter": "true", "morphology": "false", "note": "additive"}
        result = run_py("select_suites.py", ["python", json.dumps(flags)])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("python=true", result.stdout)
        self.assertIn('python_suites=["bani","hutter"]', result.stdout)
        idle = run_py("select_suites.py", ["python", "{}"])
        self.assertIn("python=false", idle.stdout)
        self.assertIn('python_suites=["morphology"]', idle.stdout)


class DupCountTest(unittest.TestCase):
    def test_growth_fails_and_names_the_blocks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            report = Path(tmp) / "report.json"
            baseline = Path(tmp) / "baseline.json"
            report.write_text(
                json.dumps(
                    {
                        "statistics": {"total": {"clones": 2, "duplicatedLines": 40, "percentage": 1}},
                        "duplicates": [
                            {
                                "firstFile": {"name": "a.py", "start": 1, "end": 8},
                                "secondFile": {"name": "b.py", "start": 3, "end": 10},
                            }
                        ],
                    }
                )
            )
            baseline.write_text(json.dumps({"clones": 1, "duplicatedLines": 40, "note": "additive"}))
            result = run_py("dup_count.py", [str(report), str(baseline)])
            self.assertEqual(result.returncode, 1)
            self.assertIn("clones", result.stderr)
            self.assertIn("a.py:1-8 repeats b.py:3-10", result.stderr)

    def test_equal_count_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            report = Path(tmp) / "report.json"
            baseline = Path(tmp) / "baseline.json"
            report.write_text(json.dumps({"statistics": {"total": {"clones": 1, "duplicatedLines": 10}}}))
            baseline.write_text(json.dumps({"clones": 1, "duplicatedLines": 10}))
            result = run_py("dup_count.py", [str(report), str(baseline)])
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
