#!/usr/bin/env python3
"""Run selected graders in a network-disabled disposable macOS sandbox."""
import argparse
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from prepare import CATALOG, HERE, copy, tree_sha


def write(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def execute(root, argv, log, seconds):
    home = root / "home"
    home.mkdir(exist_ok=True)
    env = {"HOME": str(home), "CFFIXED_USER_HOME": str(home), "TMPDIR": str(home),
           "XDG_DATA_HOME": str(home), "XDG_CACHE_HOME": str(home), "XDG_CONFIG_HOME": str(home),
           "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8", "PYTHONDONTWRITEBYTECODE": "1"}
    timed_out = False
    with log.open("w") as stream:
        process = subprocess.Popen(list(map(str, argv)),
                                   cwd=root, env=env, stdout=stream, stderr=subprocess.STDOUT,
                                   start_new_session=True)
        try:
            process.wait(timeout=seconds)
        except subprocess.TimeoutExpired:
            timed_out = True
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
    return {"exit": process.returncode, "timedOut": timed_out, "log": log.name}


def errors(log):
    return [line.strip() for line in log.read_text(errors="replace").splitlines()
            if re.search(r"SCRIPT ERROR:|(?:^|\b)Parse Error:|^ERROR:", line)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("prepared", "project", "output", "godot"):
        parser.add_argument(f"--{name}", required=True, type=Path)
    parser.add_argument("--trajectory", help="optional single CEGame public trajectory for a fast rerun")
    parser.add_argument("--headless", action="store_true", help="CEGame D1–D5 diagnostic; no actual visual evidence")
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("the local grader uses macOS sandbox-exec; use upstream Docker on Linux")
    prepared = args.prepared.resolve()
    source = args.project.resolve()
    godot = args.godot.resolve()
    if godot.is_dir():
        godot = (godot / "Contents/MacOS/Godot").resolve()
    root = args.output.resolve()
    meta = json.loads((prepared / "input.json").read_text())
    case = next(c for c in CATALOG["cases"] if c["id"] == meta["id"])
    if source == root or root.is_relative_to(source):
        parser.error("output must be outside candidate")
    root.mkdir(mode=0o700)
    work, judge = root / "project", root / "judge"
    work.mkdir()
    judge.mkdir()
    copy(source, work)
    copy(prepared / "judge", judge)
    (root / "captures").mkdir()
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required")
    proxy = root / "godot"
    launcher = [node, "--import", str(HERE.parents[1] / "node_modules/tsx/dist/loader.mjs"),
                str(HERE / "grade-exec.mjs"), str(root), str(godot)]
    proxy.write_text("#!/bin/sh\nexec " + shlex.join(launcher) + ' "$@"\n')
    proxy.chmod(0o700)
    source_hash = tree_sha(work)
    record = {"case": case, "candidateSha256": source_hash, "godot": str(godot)}
    record["version"] = execute(root, [proxy, "--version"], root / "godot-version.log", 15)
    record["godotVersion"] = (root / "godot-version.log").read_text().strip().splitlines()[-1:]
    if case["suite"] == "cegame":
        command = [sys.executable, "-B", judge / "evaluation/evaluate.py",
                   "--project", work, "--output", root / "native", "--godot", proxy, "--timeout", "55"]
        if args.trajectory:
            command += ["--trajectory", args.trajectory]
        if args.headless:
            command.append("--headless")
        record["native"] = execute(root, command, root / "native.log", 270)
        if (root / "native/score.json").is_file():
            score = json.loads((root / "native/score.json").read_text())
            record["score"] = {k: score.get(k) for k in ("classification", "evaluation_valid", "final_score", "dimensions")}
            record["validator"] = execute(root, [
                sys.executable, "-B", judge / "evaluation/validate_score.py",
                "--score", root / "native/score.json", "--check-evidence",
            ], root / "validate-score.log", 30)
    elif case["suite"] == "gamedev":
        if not any(x.startswith("4.4.1.") for x in record["godotVersion"]):
            raise ValueError(f"GameDevBench requires Godot 4.4.1: {record['godotVersion']}")
        config = json.loads((judge / "original/task_config.json").read_text())
        for path in ("scenes/test.tscn", "scripts/test.gd", "scripts/test.gd.uid"):
            src = judge / "original" / path
            if src.is_file():
                dest = work / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dest)
        flags = [] if config.get("requires_display") else ["--headless"]
        record["import"] = execute(root, [proxy, *flags, "--import", "--quit", "--path", work], root / "import.log", 55)
        record["native"] = execute(root, [proxy, *flags, "--path", work, "res://scenes/test.tscn"], root / "native.log", 50)
        log = (root / "native.log").read_text(errors="replace")
        sys.path.insert(0, str(judge))
        from gamedevbench.src.utils.validation import ValidationParser
        result = ValidationParser.parse_output(log)
        record["score"] = {"passed": result.success, "message": result.message, "marker": bool(re.search("VALIDATION_(PASSED|FAILED)", log))}
        record["scriptErrors"] = errors(root / "import.log") + errors(root / "native.log")
    else:
        # Local fallback for hosts without the upstream Linux seat / judge.
        # No published GameAnything score is computed by the fallback.
        shutil.copyfile(HERE / "capture.gd", root / "capture.gd")
        record["method"] = "local-godot-probe-plus-vision; not official GameAnything"
        record["import"] = execute(root, [proxy, "--headless", "--import", "--quit", "--path", work], root / "import.log", 180)
        entry = [proxy, "--path", work, "--rendering-method", "gl_compatibility", "--script",
                 root / "capture.gd", "--", root / "captures"]
        record["native"] = execute(root, entry, root / "native.log", 45)
        record["scriptErrors"] = errors(root / "import.log") + errors(root / "native.log")
        record["captures"] = [str(p.relative_to(root)) for p in sorted((root / "captures").glob("frame-*.png"))]
        if (root / "captures/observations.json").is_file():
            record["observations"] = json.loads((root / "captures/observations.json").read_text())
    write(root / "grade.json", record)
    print(json.dumps(record, ensure_ascii=False))


if __name__ == "__main__":
    main()
