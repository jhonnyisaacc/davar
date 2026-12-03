"""Opt-in regression harness. Legacy generation runs only in disposable copies."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import tarfile
import tempfile
from pathlib import Path

import yaml

from .build import build
from .core import ROOT, SOURCES, cli_dest, digest, encoded, read_json

ALLOWED = (
    "contracts/biblical-knowledge/v1/",
    "data/knowledge/",
    "scripts/knowledge/",
    "tests/fixtures/knowledge/",
    "tests/test_knowledge_",
)
WORKFLOW = ".github/workflows/knowledge-foundation.yml"
CI_WORKFLOW = ".github/workflows/ci.yml"
KNOWLEDGE_COMMANDS = (
    "python -m pytest -q tests/test_knowledge_*.py tests/test_commentary_corpus.py",
    "python -m scripts.knowledge check",
    "scripts.knowledge.compatibility boundary",
    "bun test tests/fixtures/knowledge/legacy-mapping.test.ts",
    "scripts.knowledge.compatibility legacy",
    "scripts/test_build_verse_index.py",
    "bun test scripts/knowledge.test.ts",
    "scripts.knowledge.compatibility shaul",
)
SHAUL_REVISION = "8c94b0fe9eca817e22340430309801d0ef76125b"
SHAUL_ORIGIN = "https://github.com/jesuisjony/shaul.git"
PILOT_INPUTS = "data/knowledge/pilot-inputs.json"
EDITIONS = "data/knowledge/registries/editions.json"
PILOT_OUTPUT = "data/knowledge/generated/pilot-v1/"
REFRESH_OUTPUTS = {
    "data/greek/preview/": ("greek/", "bundles/greek-sblgnt"),
    "data/dict/lexicon/": ("dict/", "bundles/dictionary"),
    "data/delitzsch/parsed/": ("besorah/", "bundles/besorah"),
}
CHANGE_REFRESHED = ("data/delitzsch/parsed/",)
KNOWLEDGE_CODE = "scripts/knowledge/"
KNOWLEDGE_TESTS = "tests/test_knowledge_"
MOVED_PYTEST = frozenset(
    {
        "tests/test_delitzsch_review.py",
        "tests/test_greek_importer.py",
        "tests/test_greek_release.py",
        "tests/test_merge_strongs.py",
    }
)


def run(args, cwd=ROOT, env=None):
    subprocess.run(args, cwd=cwd, env=env, check=True)


def fetch_shaul(destination: Path):
    run(["git", "init", "--quiet", str(destination)])
    run(["git", "remote", "add", "origin", SHAUL_ORIGIN], cwd=destination)
    run(["git", "fetch", "--depth", "1", "origin", SHAUL_REVISION], cwd=destination)
    run(["git", "checkout", "--quiet", "FETCH_HEAD"], cwd=destination)


OLD_GITHUB_OWNER = b"github.com/jhonnyisaacc"
NEW_GITHUB_OWNER = b"github.com/jesuisjony"


def github_owner_rename_only(before: bytes, after: bytes) -> bool:
    """Permit rewriting the retired GitHub owner in otherwise identical files."""
    return before.replace(OLD_GITHUB_OWNER, NEW_GITHUB_OWNER) == after


def publication_compatible(path: str, before: bytes, after: bytes) -> bool:
    """Permit only the optional publication extension and metadata-only rehashes."""
    if path == "contracts/biblical-knowledge/v1/README.md":
        return after.startswith(before)
    schema = "contracts/biblical-knowledge/v1/manifest.schema.json"
    pilot = "data/knowledge/generated/pilot-v1/"
    if path != schema and not (path.startswith(pilot + "bundles/") or path == pilot + "manifest.json"):
        return False
    try:
        old, new = json.loads(before), json.loads(after)
        if path == schema:
            extension = new.get("properties", {}).pop("artifacts", None)
            expected = {"type": "array", "items": {"$ref": "https://davar.bible/contracts/biblical-knowledge/v1/artifact.schema.json"}}
            return extension == expected and new == old
        for payload in (old, new):
            payload.pop("input_manifest_digest", None)
            if path == pilot + "manifest.json":
                for entry in payload.get("files", []):
                    entry.pop("sha256", None)
        return old == new
    except (ValueError, TypeError, AttributeError):
        return False


def _without(rows, keys):
    return [{k: v for k, v in row.items() if k not in keys} for row in rows]


def repinned_inputs(before: bytes, after: bytes) -> tuple[tuple[str, str], ...]:
    try:
        old, new = json.loads(before), json.loads(after)
        old_inputs, new_inputs = old.pop("inputs"), new.pop("inputs")
        if old != new or _without(old_inputs, {"path", "sha256"}) != _without(
            new_inputs, {"path", "sha256"}
        ):
            return ()
        return tuple(
            (a["path"], b["path"]) for a, b in zip(old_inputs, new_inputs) if a != b
        )
    except (ValueError, TypeError, AttributeError, KeyError):
        return ()


def repinned_editions(
    before: bytes, after: bytes, repinned: tuple[tuple[str, str], ...]
) -> bool:
    try:
        old, new = json.loads(before), json.loads(after)
        if _without(old, {"source_revision"}) != _without(new, {"source_revision"}):
            return False
        return all(
            a["source_revision"] == b["source_revision"]
            or any(
                a["source_revision"] in old_path and b["source_revision"] in new_path
                for old_path, new_path in repinned
            )
            for a, b in zip(old, new)
        )
    except (ValueError, TypeError, AttributeError, KeyError):
        return False


def changed_files(base: str, root: Path) -> list[str]:
    return subprocess.check_output(
        ["git", "diff", "--name-status", base, "--"], cwd=root, text=True
    ).splitlines()


def source_refresh(base: str, root: Path) -> tuple[tuple[str, str], ...]:
    changed = changed_files(base, root)
    builder_edits = any(
        path.startswith(KNOWLEDGE_CODE) and path != KNOWLEDGE_CODE + "compatibility.py"
        for path in (line.split("\t")[-1] for line in changed)
    )
    if builder_edits or f"M\t{PILOT_INPUTS}" not in changed:
        return ()
    before = subprocess.check_output(["git", "show", f"{base}:{PILOT_INPUTS}"], cwd=root)
    return repinned_inputs(before, (root / PILOT_INPUTS).read_bytes())


def refreshed_outputs(
    repinned: tuple[tuple[str, str], ...], changed: tuple[str, ...] = ()
) -> tuple[str, ...]:
    sources = [new_path for _, new_path in repinned]
    if repinned:
        sources += [path for path in changed if path.startswith(CHANGE_REFRESHED)]
    return tuple(
        output
        for prefix, outputs in REFRESH_OUTPUTS.items()
        if any(source.startswith(prefix) for source in sources)
        for output in outputs
    )


def moved_pytest_step(step) -> bool:
    """True when the step only runs pytest files owned by another workflow."""
    if not isinstance(step, dict) or set(step) != {"run"}:
        return False
    parts = str(step.get("run", "")).split()
    if parts[:3] != ["python", "-m", "pytest"]:
        return False
    files = [part for part in parts[3:] if part != "-q"]
    return bool(files) and set(files) <= MOVED_PYTEST


def timeout_compatible(old_job: dict, new_job: dict) -> bool:
    """A missing timeout may be added. An existing timeout may not shrink."""
    old_timeout = old_job.get("timeout-minutes")
    new_timeout = new_job.get("timeout-minutes")
    if old_timeout is None:
        return True
    if not isinstance(old_timeout, int) or not isinstance(new_timeout, int):
        return False
    return new_timeout >= old_timeout


def workflow_change_additive(before: bytes, after: bytes) -> bool:
    """Allow workflow edits that keep or widen CI coverage.

    Trigger paths may only grow. A job may gain timeout-minutes, and an
    existing timeout may not shrink. Pytest files owned by Besorah quality or
    Greek source quality may leave this workflow. Any other removed path,
    dropped command, or toolchain change fails closed.
    """
    # NOTE: YAML 1.1 parses the `on:` trigger key as boolean True. Normalize it
    # so the coverage comparison below sees the real trigger config.
    def load(payload: bytes):
        try:
            doc = yaml.safe_load(payload)
        except Exception:
            return None
        if not isinstance(doc, dict):
            return None
        if True in doc and "on" not in doc:
            doc["on"] = doc.pop(True)
        return doc

    old, new = load(before), load(after)
    if old is None or new is None:
        return False
    old_on, new_on = old.get("on", {}) or {}, new.get("on", {}) or {}
    for trigger in ("pull_request", "push"):
        old_trigger = old_on.get(trigger, {}) or {}
        new_trigger = new_on.get(trigger, {}) or {}
        if set(old_trigger.get("paths", []) or []) - set(
            new_trigger.get("paths", []) or []
        ):
            return False
        if {k: v for k, v in old_trigger.items() if k != "paths"} != {
            k: v for k, v in new_trigger.items() if k != "paths"
        }:
            return False
    if {k: v for k, v in old_on.items() if k not in ("pull_request", "push")} != {
        k: v for k, v in new_on.items() if k not in ("pull_request", "push")
    }:
        return False

    def step_covers(old_step, new_step) -> bool:
        if not isinstance(old_step, dict) or not isinstance(new_step, dict):
            return old_step == new_step
        if {k: v for k, v in old_step.items() if k != "run"} != {
            k: v for k, v in new_step.items() if k != "run"
        }:
            return False
        if "run" not in old_step:
            return "run" not in new_step
        return "run" in new_step and set(str(old_step["run"]).split()) <= set(
            str(new_step["run"]).split()
        )

    def steps_compatible(old_steps, new_steps) -> bool:
        # Old steps must survive in order; added steps are widening, so allowed.
        pos = 0
        for old_step in old_steps:
            if moved_pytest_step(old_step):
                continue
            while pos < len(new_steps) and not step_covers(
                old_step, new_steps[pos]
            ):
                pos += 1
            if pos == len(new_steps):
                return False
            pos += 1
        return True

    old_jobs, new_jobs = old.get("jobs", {}) or {}, new.get("jobs", {}) or {}
    if set(old_jobs) - set(new_jobs):
        return False
    for name, old_job in old_jobs.items():
        new_job = new_jobs[name]
        if {k: v for k, v in old_job.items() if k not in ("steps", "timeout-minutes")} != {
            k: v for k, v in new_job.items() if k not in ("steps", "timeout-minutes")
        }:
            return False
        if not timeout_compatible(old_job, new_job):
            return False
        if not steps_compatible(
            old_job.get("steps", []) or [], new_job.get("steps", []) or []
        ):
            return False

    rest = {
        key for key in list(old) + list(new) if key not in ("on", "jobs")
    }
    return all(old.get(key) == new.get(key) for key in rest) and set(
        k for k in old if k not in ("on", "jobs")
    ) == set(k for k in new if k not in ("on", "jobs"))


def folded_knowledge_commands(root: Path) -> bool:
    path = root / CI_WORKFLOW
    if not path.is_file():
        return False
    text = path.read_text(encoding="utf-8")
    return all(command in text for command in KNOWLEDGE_COMMANDS)


def boundary(base: str, root=ROOT, shaul_root: Path | None = None):
    changes = subprocess.check_output(
        ["git", "diff", "--name-status", base, "--"], cwd=root, text=True
    )
    knowledge_edits = False
    repinned = source_refresh(base, root)
    for line in changes.splitlines():
        status, path = line.split("\t", 1)
        if not (path.startswith(ALLOWED) or path in (WORKFLOW, CI_WORKFLOW)):
            continue
        if path.startswith(KNOWLEDGE_CODE) and status != "A":
            knowledge_edits = True
            continue
        # Companion tests track scripts/knowledge/. Edits stay gated by the
        # pinned Shaul checkout below, same as knowledge script edits.
        if path.startswith(KNOWLEDGE_TESTS) and status == "M":
            knowledge_edits = True
            continue
        if path == CI_WORKFLOW or (path == WORKFLOW and status == "D"):
            if (root / WORKFLOW).is_file() or folded_knowledge_commands(root):
                continue
            raise ValueError("Knowledge checks left .github/workflows/ci.yml: " + line)
        if status == "M":
            before = subprocess.check_output(["git", "show", f"{base}:{path}"], cwd=root)
            after = (root / path).read_bytes()
            if path == WORKFLOW and workflow_change_additive(before, after):
                continue
            if publication_compatible(path, before, after):
                continue
            if github_owner_rename_only(before, after):
                continue
            if repinned and (
                path == PILOT_INPUTS
                or path.startswith(PILOT_OUTPUT)
                or (path == EDITIONS and repinned_editions(before, after, repinned))
            ):
                continue
        if status != "A":
            raise ValueError("Non-additive or out-of-scope change: " + line)
    untracked = subprocess.check_output(
        ["git", "ls-files", "--others", "--exclude-standard"], cwd=root, text=True
    )
    for path in untracked.splitlines():
        if not (path.startswith(ALLOWED) or path == WORKFLOW):
            continue
    for directory in ("shared", "web", "mobile", "scripts/generate-static-data"):
        for path in (root / directory).rglob("*"):
            if path.suffix in (".ts", ".tsx", ".js", ".py") and not any(
                x in path.parts for x in ("node_modules", "public", "dist")
            ):
                text = path.read_text(encoding="utf-8")
                if (
                    "scripts.knowledge" in text
                    or "biblical-knowledge" in text
                    or "scripts/knowledge" in text
                ):
                    raise ValueError(
                        "Legacy dependency on foundation: "
                        + str(path.relative_to(root))
                    )
    if knowledge_edits:
        if shaul_root is None:
            with tempfile.TemporaryDirectory(prefix="davar-shaul-pin-") as temp:
                checkout = Path(temp) / "shaul"
                fetch_shaul(checkout)
                shaul(checkout, root)
        else:
            shaul(shaul_root, root)
        print("Shaul output unchanged and legacy import isolation: OK")
    else:
        print("Additive file boundary and legacy import isolation: OK")


_GREEK_SHARD = re.compile(r"^greek/.+/lexicon/G\d+\.json$")


def _greek_manifest(name: str) -> bool:
    return name == "greek/manifest.json" or (
        name.startswith("greek/") and name.endswith("/manifest.json")
    )


def tree(path: Path, *, legacy_clock=False, refreshed: tuple[str, ...] = ()):
    result = {}
    for file in sorted(path.rglob("*")):
        if not file.is_file():
            continue
        name = file.relative_to(path).as_posix()
        data = file.read_bytes()
        if legacy_clock and (
            name in ("manifest.json", "version.json", "bundles/versions.json")
            or _greek_manifest(name)
        ):
            payload = read_json(file)
            prepare_legacy_digest(name, payload, refreshed)
            data = encoded(payload)
        result[name] = digest(data)
    return result


def prepare_legacy_digest(name: str, payload: dict, refreshed: tuple[str, ...] = ()) -> None:
    if name in ("manifest.json", "version.json"):
        # Exactly the two pre-existing clock-derived values are excluded.
        for key in ("version", "generated_at"):
            payload.pop(key, None)
    if _greek_manifest(name):
        payload.pop("lexicon_shards", None)
    if "greek/" in refreshed:
        if name == "bundles/versions.json":
            for key in [key for key in payload if key.startswith("greek:")]:
                payload.pop(key)
        if name == "manifest.json":
            payload.get("bundles", {}).get("versions", {}).pop("checksum", None)
    if "bundles/dictionary" in refreshed:
        if name == "bundles/versions.json":
            payload.pop("dictionary", None)
        if name == "manifest.json":
            bundles = payload.get("bundles", {})
            bundles.pop("dictionary", None)
            bundles.pop("versions", None)
    if "bundles/besorah" in refreshed and name == "manifest.json":
        payload.get("bundles", {}).pop("besorah", None)


def legacy_generation_differences(
    expected: dict, actual: dict, refreshed: tuple[str, ...] = ()
) -> list[str]:
    differences = []
    for name in sorted(expected.keys() | actual.keys()):
        if expected.get(name) == actual.get(name):
            continue
        if name not in expected and _GREEK_SHARD.fullmatch(name):
            continue
        if refreshed and name.startswith(refreshed):
            continue
        differences.append(name)
    return differences


def archive(root: Path, revision: str, destination: Path):
    destination.mkdir()
    process = subprocess.Popen(
        ["git", "archive", "--format=tar", revision], cwd=root, stdout=subprocess.PIPE
    )
    try:
        with tarfile.open(fileobj=process.stdout, mode="r|") as tar:
            tar.extractall(destination, filter="data")
    finally:
        process.stdout.close()
    if process.wait() != 0:
        raise ValueError("git archive failed")


def legacy(base: str, root=ROOT):
    boundary(base, root)
    changed = tuple(line.split("\t")[-1] for line in changed_files(base, root))
    refreshed = refreshed_outputs(source_refresh(base, root), changed)
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"SUPABASE_URL", "PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"}
    }
    with tempfile.TemporaryDirectory(prefix="davar-legacy-compat-") as temporary:
        work = Path(temporary).resolve()
        baseline_outputs = {}
        # Process sequentially: two full corpora and their generated trees need not coexist.
        for label, revision in (("base", base), ("candidate", "HEAD")):
            with tempfile.TemporaryDirectory(
                prefix=label + "-", dir=work
            ) as checkout_parent:
                checkout = Path(checkout_parent) / "checkout"
                archive(root, revision, checkout)
                for export in ("0", "1"):
                    if export == "1":
                        # Synthetic text only. No original TS2009 files or remote credentials.
                        path = checkout / "data/ts2009/genesis.json"
                        if path.exists():
                            raise ValueError(
                                "Unexpected TS2009 input in source archive"
                            )
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(
                            encoded(
                                {
                                    "chapters": [
                                        {
                                            "chapter": 1,
                                            "verses": [
                                                {
                                                    "verse": 1,
                                                    "text": "SYNTHETIC COMPATIBILITY FIXTURE",
                                                }
                                            ],
                                        }
                                    ]
                                }
                            )
                        )
                    run(
                        ["bun", "scripts/generate-static-data/index.ts"],
                        checkout,
                        {**env, "EXPORT_TS2009_STATIC": export},
                    )
                    actual = tree(
                        checkout / "web/public/data", legacy_clock=True, refreshed=refreshed
                    )
                    if label == "base":
                        baseline_outputs[export] = actual
                        continue
                    expected = baseline_outputs[export]
                    differences = legacy_generation_differences(expected, actual, refreshed)
                    if differences:
                        raise ValueError(
                            "Legacy generation changed: " + repr(differences[:20])
                        )
                    before = tree(checkout / "web/public/data")
                    build(work / ("knowledge-" + export), root)
                    if before != tree(checkout / "web/public/data"):
                        raise ValueError(
                            "Foundation generation changed legacy artifacts"
                        )
                    if (checkout / "web/public/data/bundles/ts2009.json").exists() != (
                        export == "1"
                    ):
                        raise ValueError("TS2009 export behavior changed")
                    print(
                        f"Legacy artifact parity and non-interference, EXPORT_TS2009_STATIC={export}: OK",
                        flush=True,
                    )
                    if export == "0":
                        for app, pattern in (
                            ("web", "src/app/services/*.test.*"),
                            ("mobile", "src/services/*.test.ts"),
                        ):
                            tests = [
                                str(p.relative_to(checkout / app))
                                for p in sorted((checkout / app).glob(pattern))
                            ]
                            # Mobile package.json uses --isolate; without it, parallel
                            # service tests can race on shared chapter fixtures.
                            cmd = ["bun", "test"]
                            if app == "mobile":
                                cmd.append("--isolate")
                            run([*cmd, *tests], checkout / app, env)


def shaul(root: Path, davar=ROOT):
    revision = subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=root, text=True
    ).strip()
    if revision != SHAUL_REVISION:
        raise ValueError("Shaul regression checkout must be at the pinned revision")
    before = {
        p: tree(root / p)
        for p in ("content", "knowledge", "generated", "static/api/v1/verse-notes")
    }
    with tempfile.TemporaryDirectory(prefix="davar-shaul-compat-") as temp:
        build(Path(temp).resolve() / "output", davar, shaul_root=root)
    if before != {p: tree(root / p) for p in before}:
        raise ValueError("Shaul files changed during read-only adapter execution")
    print("Pinned Shaul source and artifact non-interference: OK")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["boundary", "legacy", "shaul"])
    parser.add_argument("--base", default="origin/main")
    for row in SOURCES.values():
        parser.add_argument(row["cli_flag"], type=Path)
    args = parser.parse_args()
    if args.command == "boundary":
        checkout = None
        for row in SOURCES.values():
            value = getattr(args, cli_dest(row["cli_flag"]))
            if value is not None:
                checkout = value.resolve()
        boundary(args.base, shaul_root=checkout)
    elif args.command == "legacy":
        legacy(args.base)
    elif args.command in SOURCES:
        row = SOURCES[args.command]
        checkout = getattr(args, cli_dest(row["cli_flag"]))
        if checkout is None:
            parser.error(f"{args.command} requires {row['cli_flag']}")
        shaul(checkout.resolve())


if __name__ == "__main__":
    main()
