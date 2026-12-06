"""Expose verification drift as independently scored Uphill checks."""
import os
import subprocess
import sys

checks = {
    "audit-current": ["scripts/check-safety-audit.py"],
    "models-current": ["verify/smt/run_smt_suite.py", "--check"],
}
with open(os.environ["UPHILL_METRICS"], "a", encoding="utf-8") as metrics:
    for name, arguments in checks.items():
        result = subprocess.run([sys.executable, *arguments], check=False)
        print(name, "pass" if result.returncode == 0 else "fail", file=metrics)
