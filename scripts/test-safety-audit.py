"""Exercise the inventory checker on isolated production and regression files."""
from hashlib import sha256
from pathlib import Path
from shutil import copyfile
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


class InventoryTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        scripts = self.root / "scripts"
        scripts.mkdir()
        self.checker = scripts / "check-safety-audit.py"
        copyfile(Path(__file__).with_name(self.checker.name), self.checker)
        (self.root / "src").mkdir()
        self.module = self.root / "src/lib.zig"
        self.module.write_text("pub const result = 42;\n")
        self.regression = self.root / "src/lib.test.zig"
        self.regression.write_text('test "case (1)" {}\n')
        self.audit = self.root / "SAFETY.md"
        digest = sha256(self.module.read_bytes()).hexdigest()
        self.audit.write_text(
            "<!-- safety-inventory:start -->\n"
            "| Source | Tier | Evidence | SHA-256 | Reviewed behavior |\n"
            "|---|---|---|---|---|\n"
            f"| src/lib.zig | [TEST] | src/lib.test.zig#case (1) | {digest} | Checks the named case. |\n"
            "<!-- safety-inventory:end -->\n"
        )

    def check(self, diagnostic=None):
        run = subprocess.run([sys.executable, self.checker], text=True, capture_output=True, timeout=10)
        if diagnostic is None:
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertIn("0 drift", run.stdout)
        else:
            self.assertEqual(run.returncode, 1, run.stdout)
            self.assertIn(diagnostic, run.stderr)

    def test_named_regression(self):
        self.check()
        for declaration in ('test "case 1" {}', '// test "case (1)" {}', 'test "case (1) more" {}'):
            with self.subTest(declaration=declaration):
                self.regression.write_text(declaration)
                self.check("Missing named regression")

    def test_changed_production_source(self):
        self.module.write_text("pub const result = 43;\n")
        self.check("Source drift or removed module")

    def test_missing_evidence(self):
        self.regression.unlink()
        self.check("Missing or invalid evidence")


if __name__ == "__main__":
    unittest.main()
