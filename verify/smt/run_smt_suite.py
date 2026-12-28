"""Check production source spans before checking each model with Z3."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

SUITE = Path(__file__).resolve().parent
ROOT = SUITE.parents[1]
PIN_COUNTS = {"abi": 1, "arithmetic": 2, "address": 1, "context": 2, "copy": 2, "execution": 2, "gas": 2, "jumpdest": 1, "packed": 1, "stack": 1, "transaction": 2}


def check_pins():
    models = json.loads((SUITE / "model_pins.json").read_text())
    proofs = {p.stem for p in (SUITE / "proofs").glob("*.smt2")}
    if set(models) != PIN_COUNTS.keys() or proofs != PIN_COUNTS.keys():
        raise ValueError("model, proof and pin inventories must match")
    for name, pins in models.items():
        if len(pins) != PIN_COUNTS[name] or len({(p["path"], p["start"]) for p in pins}) != len(pins):
            raise ValueError(f"{name}: incomplete or duplicate source spans")
        for pin in pins:
            source = (ROOT / pin["path"]).read_text()
            start, end = pin["start"], pin["end"]
            if source.count(start) != 1:
                raise ValueError(f"{name}: missing or ambiguous start marker")
            lo = source.index(start)
            hi = source.index(end, lo + len(start)) + len(end)
            digest = hashlib.sha256(source[lo:hi].encode()).hexdigest()
            if digest != pin["sha256"]:
                raise ValueError(f"{name}: production source drift in {pin['path']}")
    return sum(map(len, models.values()))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="check just the source pins")
    args = parser.parse_args()
    print(f"{check_pins()} source pins verified")
    if args.check:
        return
    for name in sorted(PIN_COUNTS):
        result = subprocess.run(
            ["z3", "-T:10", str(SUITE / "proofs" / (name + ".smt2"))],
            capture_output=True, text=True, timeout=15,
        )
        if result.returncode or result.stderr or result.stdout.splitlines() != ["sat", "unsat"]:
            raise SystemExit(f"{name} failed: {result.stdout} {result.stderr}")
        print(f"{name}: satisfiable hypotheses, no counterexample")


if __name__ == "__main__":
    main()
