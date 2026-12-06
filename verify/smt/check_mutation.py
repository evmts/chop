"""Exercise the pin checker against source drift in a disposable fixture."""
from pathlib import Path
import json
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

SUITE = Path(__file__).resolve().parent
ROOT = SUITE.parents[1]
with TemporaryDirectory() as tmp:
    tree = Path(tmp)
    shutil.copytree(SUITE, tree / "verify/smt")
    pins = json.loads((SUITE / "model_pins.json").read_text())
    for path in {pin["path"] for group in pins.values() for pin in group}:
        (tree / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / path, tree / path)
    check = [sys.executable, str(tree / "verify/smt/run_smt_suite.py"), "--check"]
    subprocess.run(check, check=True)
    gas = tree / "src/evm/intrinsic-gas.ts"
    gas.write_text(gas.read_text().replace("const TX_BASE_COST = 21000n", "const TX_BASE_COST = 21001n"))
    result = subprocess.run(check, capture_output=True, text=True)
    if not result.returncode or "gas: production source drift" not in result.stderr:
        raise SystemExit("source mutation did not trigger the expected pin failure")
    print("mutated transaction base cost rejected")
