"""Audit the kernel dependencies of every theorem in Chop's Lean sources."""
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent
modules = [
    ".".join(path.relative_to(ROOT).with_suffix("").parts)
    for path in sorted(ROOT.rglob("*.lean"))
    if not any(part.startswith(".") for part in path.relative_to(ROOT).parts)
]
imports = "\n".join(f"import {module}" for module in modules)
module_names = ", ".join(f"`{module}" for module in modules)
audit = """
open Lean Elab Command in
run_cmd do
  let env ← getEnv
  let modules : List Name := [MODULE_NAMES]
  let allowed : List Name := [``propext, ``Classical.choice, ``Quot.sound]
  let mut count : Nat := 0
  for (name, info) in env.constants.toList do
    let some modIdx := env.getModuleIdxFor? name | continue
    unless modules.contains env.header.moduleNames[modIdx.toNat]! do continue
    match info with
    | .axiomInfo _ => throwError "project axiom {name}"
    | .thmInfo _ =>
        count := count + 1
        for ax in ← collectAxioms name do
          unless allowed.contains ax do throwError "{name} depends on {ax}"
    | _ => pure ()
  if count == 0 then throwError "no project theorems found"
  logInfo m!"{count} theorem declarations audited"
""".replace("MODULE_NAMES", module_names)

with TemporaryDirectory() as tmp:
    path = Path(tmp) / "Audit.lean"
    path.write_text("import Lean\n" + imports + "\n" + audit)
    subprocess.run(["lake", "env", "lean", str(path)], cwd=ROOT, check=True)
