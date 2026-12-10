#!/usr/bin/env python3
"""Prepare one pinned public task without putting graders in the solver project."""
import argparse
import concurrent.futures
import hashlib
import json
import re
import shutil
import subprocess
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
CATALOG = json.loads((HERE / "cases.json").read_text())


def checksum(data):
    return hashlib.sha256(data).hexdigest()


def fetch(url):
    with urllib.request.urlopen(url, timeout=45) as response:
        data = response.read(128 * 1024 * 1024 + 1)
    if len(data) > 128 * 1024 * 1024:
        raise ValueError("individual download exceeds task budget")
    return data


def copy(source, destination, skip=lambda path: False):
    for item in source.iterdir():
        if (item.name.startswith(".") and item.name != ".gdignore") or skip(item):
            continue
        target = destination / item.name
        if item.is_symlink():
            raise ValueError(f"symlink in source package: {item.name}")
        if item.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            copy(item, target, skip)
        elif item.is_file():
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(item, target)
        else:
            raise ValueError(f"unsupported source file: {item.name}")


def tree_sha(root):
    records = sorted(
        (p.relative_to(root).as_posix().encode(), checksum(p.read_bytes()))
        for p in root.rglob("*") if p.is_file()
    )
    return checksum(b"".join(p + b"\t" + h.encode() + b"\n" for p, h in records))


def explode(data_path, root, task):
    prefix = ("tasks", task)
    with zipfile.ZipFile(data_path) as archive:
        for e in archive.infolist():
            parts = PurePosixPath(e.filename).parts
            if (parts[:2] != prefix or len(parts) < 3 or ".." in parts or "\\" in e.filename
                    or e.is_dir() or any(x.startswith(".") for x in parts[2:])):
                continue
            if e.file_size > 64 * 1024 * 1024 or (e.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("unsupported archive entry")
            dest = root.joinpath(*parts[2:])
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(archive.read(e))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", choices=[c["id"] for c in CATALOG["cases"]])
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--cegame", type=Path, help="pinned CEGame Git checkout; sparse checkout is sufficient")
    parser.add_argument("--gameanything", type=Path, help="pinned GameAnything checkout or source tarball extraction")
    parser.add_argument("--tps", type=Path, help="pinned host checkout or exact source tarball extraction")
    args = parser.parse_args()
    selected = next(c for c in CATALOG["cases"] if c["id"] == args.case)
    source = CATALOG["sources"][selected["suite"]]
    root = args.output.resolve()
    root.mkdir(mode=0o700)
    project, judge = root / "project", root / "judge"
    project.mkdir()
    judge.mkdir()
    images = []
    if selected["suite"] == "cegame":
        if not args.cegame:
            parser.error("--cegame required")
        rev = subprocess.check_output(["git", "-C", str(args.cegame), "rev-parse", "HEAD"], text=True).strip()
        if rev != source["revision"]:
            raise ValueError("wrong CEGame revision")
        sample = args.cegame / "godot" / "samples" / args.case
        copy(sample / "input", project, lambda path: path == sample / "input" / "sp")
        copy(sample / "input" / "sp", project)
        copy(sample / "evaluation", judge / "evaluation")
        shutil.copyfile(sample / "sample.json", judge / "sample.json")
        names = judge / "input/sp/benchmark/naming-tables.json"
        names.parent.mkdir(parents=True)
        shutil.copyfile(sample / "input/sp/benchmark/naming-tables.json", names)
        prompt = (project / "INITIAL_AGENT_PROMPT-en.md").read_text().strip()
        prompt += ("\nThe provided sp/ starter is already at the project root (project.godot); work there. "
                   "The other input files and asset directories are also at the root. "
                   "The host enforces a shorter smoke-test budget; begin implementation promptly and keep a runnable project.")
    elif selected["suite"] == "gamedev":
        def skip(item):
            p = item.name.lower()
            return p.startswith("test") or p == "task_config.json" or p.endswith((".log", ".md"))
        raw = f"https://raw.githubusercontent.com/{source['repo']}/{source['revision']}"
        archive = root / "source.zip"
        archive.write_bytes(fetch(f"{raw}/tasks/{args.case}.zip"))
        original = judge / "original"
        explode(archive, original, args.case)
        copy(original, project, skip)
        for path in ("constants.py", "validation.py", "data_types.py"):
            dest = judge / "gamedevbench" / "src" / "utils" / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(fetch(f"{raw}/gamedevbench/src/utils/{path}"))
        prompt = json.loads((original / "task_config.json").read_text())["instruction"]
        prompt += ("\nImplement this in the supplied Godot project; keep unrelated features and resources intact. "
                   "Run authorized native checks where possible and report only checks actually run.")
    else:
        if not args.gameanything or not args.tps:
            parser.error("--gameanything and --tps required")
        if source["hostRevision"] not in args.tps.name:
            host_rev = subprocess.check_output(["git", "-C", str(args.tps), "rev-parse", "HEAD"], text=True).strip()
            if host_rev != source["hostRevision"]:
                raise ValueError("wrong Godot TPS host revision")
        if source["revision"] not in args.gameanything.name:
            rev = subprocess.check_output(["git", "-C", str(args.gameanything), "rev-parse", "HEAD"], text=True).strip()
            if rev != source["revision"]:
                raise ValueError("wrong GameAnything release")
        base = args.gameanything / "benchmark" / "construction"
        task = base / "tasks" / args.case
        copy(args.tps, project)
        copy(base / "rubrics" / args.case, judge)
        shutil.copyfile(args.gameanything / "gab/game/godot_tps/devkit/README.md", project / "BENCHMARK_DEVKIT.md")
        prompt = (task / "instruction_fine.md").read_text().strip()
        prompt += ("\nThe pinned vanilla Godot TPS host is already in the project. Implement changes in place while preserving the stock game, and write ACCESS.md with player entry, actual controls, and how to verify the experience. "
                   "Use the benchmark references described below. The official game CLI is not present; use the authorized Godot tools. "
                   "Do not hand over a separate game or modify the reference images.")
        references = re.findall(r"hf_path: (media/[^\s]+)\n  sha256: ([0-9a-f]{64})",
                                (task / "references.yaml").read_text())
        if not references:
            raise ValueError("official reference manifest is empty")
        (project / "references").mkdir()
        # Keep task stimuli out of the Godot importer and separate from hand-in art.
        (project / "references" / ".gdignore").touch()
        def fetch_image(ref):
            path, expected = ref
            if not re.fullmatch(rf"media/{re.escape(args.case)}/img[0-9]+\.jpg", path):
                raise ValueError("unexpected reference path")
            data = fetch(f"https://huggingface.co/datasets/GameAnything/GameAnything-Bench/resolve/{source['mediaRevision']}/{path}")
            if checksum(data) != expected:
                raise ValueError(f"published reference digest mismatch: {path}")
            name = f"references/{PurePosixPath(path).name}"
            (project / name).write_bytes(data)
            return name
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
            images = list(executor.map(fetch_image, references))
    if not (project / "project.godot").is_file():
        raise ValueError("starter project.godot missing")
    (root / "input.json").write_text(json.dumps({
        "id": args.case, "revision": source["revision"], "prompt": prompt,
        "images": images, "starterSha256": tree_sha(project),
    }, indent=2) + "\n")
    print(f"{args.case}\t{root}", flush=True)


if __name__ == "__main__":
    main()
