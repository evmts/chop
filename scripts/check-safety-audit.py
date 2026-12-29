#!/usr/bin/env python3
"""Check the module-level boundary inventory and evidence in SAFETY.md."""
from hashlib import sha256
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
START = "<!-- safety-inventory:start -->"
END = "<!-- safety-inventory:end -->"
EXTENSIONS = {".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".zig", ".swift", ".h", ".c", ".cpp", ".rs"}
SUPPORT = {"src/cli/test-helpers.ts", "src/cli/test-server.ts", "ui/solid/test-setup.ts"}
TIERS = {"[FV]", "[FUZZ]", "[TEST]", "[ARG]"}


def sources():
    result = {}
    for folder in ("src", "bin", "ui"):
        for path in (ROOT / folder).rglob("*"):
            rel = path.relative_to(ROOT)
            name = path.name
            if {"node_modules", "dist", ".zig-cache", "zig-out"} & set(rel.parts):
                continue
            if folder == "ui" and "solid" not in rel.parts and path.suffix not in {".zig", ".swift", ".h", ".c", ".cpp", ".rs"}:
                continue
            if (path.suffix not in EXTENSIONS or name.endswith(".build.zig") or name == "build.zig"
                    or re.search(r"\.(test|spec)\.[^.]+$", name) or str(rel) in SUPPORT):
                continue
            result[str(rel)] = sha256(path.read_bytes()).hexdigest()
    return result


def main():
    expected = sources()
    doc = (ROOT / "SAFETY.md").read_text()
    if doc.count(START) != 1 or doc.count(END) != 1 or doc.index(START) >= doc.index(END):
        sys.exit("Missing or duplicated inventory delimiters")
    registry = doc.split(START)[1].split(END)[0].strip().splitlines()
    seen = set()
    errors = []
    if registry[:2] != ["| Source | Tier | Evidence | SHA-256 | Reviewed behavior |", "|---|---|---|---|---|"]:
        sys.exit("Invalid inventory header")
    for line in registry[2:]:
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) != 5:
            errors.append(f"Malformed audit row: {line}")
            continue
        path, tier, evidence, digest, claim = cells
        if path in seen:
            errors.append(f"Duplicate module: {path}")
        seen.add(path)
        if expected.get(path) != digest:
            errors.append(f"Source drift or removed module: {path}")
        if len(claim) < 16 or tier not in TIERS:
            errors.append(f"Missing boundary argument or invalid tier: {path}")
        if tier == "[ARG]":
            if evidence != "—":
                errors.append(f"Unexpected executable evidence for argument: {path}")
            continue
        artifact, _, case = evidence.partition("#")
        target = ROOT / artifact
        if (not artifact or not target.resolve().is_relative_to(ROOT) or not target.is_file()
                or target.resolve() == (ROOT / path).resolve()):
            errors.append(f"Missing or invalid evidence: {evidence}")
        elif tier == "[TEST]":
            if target.suffix == ".zig":
                declaration = r'(?m)^test "' + re.escape(case) + r'"[ \t]*\{'
            else:
                declaration = r"""(?m)^\s*(?:it|test)(?:\.(?:effect|scoped|live))?\(\s*(["'])""" + re.escape(case) + r"\1\s*,"
            if ".test." not in target.name or not case or not re.search(declaration, target.read_text()):
                errors.append(f"Missing named regression: {evidence}")
        elif tier == "[FV]" and target.suffix not in {".lean", ".smt2"}:
            errors.append(f"Invalid proof artifact: {evidence}")
    errors.extend(f"Unreviewed module: {path}" for path in sorted(expected.keys() - seen))
    if not expected or errors:
        sys.exit("\n".join(errors) or "Empty inventory")
    print(f"{len(expected)} safety audit entries, 0 drift")


if __name__ == "__main__":
    main()
