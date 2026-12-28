"""Drive the bundled TUI in a terminal, including account regeneration and compilation."""

import errno
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
from pathlib import Path


CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")


def expect(master, expected, child):
    output = b""
    deadline = time.monotonic() + 15
    refreshed = False
    while expected not in CSI.sub(b"", output) and time.monotonic() < deadline:
        if not select.select([master], [], [], 0.1)[0]:
            # OpenTUI may send only changed cells, leaving gaps in the byte stream.
            # Ask for one full repaint before testing the same text again.
            if output and not refreshed and child.poll() is None:
                rows, cols, _, _ = struct.unpack("HHHH", fcntl.ioctl(master, termios.TIOCGWINSZ, bytes(8)))
                fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols + 1, 0, 0))
                child.send_signal(signal.SIGWINCH)
                refreshed = True
            continue
        try:
            output += os.read(master, 65536)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
    if expected not in CSI.sub(b"", output):
        clean = CSI.sub(b"", output)
        clean = re.sub(rb" {2,}", b" ", clean)
        raise AssertionError(f"Expected terminal to display {expected!r}. Output: {clean[-2000:]!r}")


def check_tui(directory):
    cli = Path(__file__).resolve().parents[1] / "dist/bin/chop.js"
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 160, 0, 0))
    child = subprocess.Popen(
        ["bun", str(cli)],
        cwd=directory,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env={**os.environ, "TERM": "xterm-256color"},
    )
    os.close(slave)
    try:
        expect(master, b"Chain ID", child)
        for key, text in [
            # Switch between reused views. Opening and leaving details also
            # removes and reattaches children within the active view.
            (b"2", b"Call History ("),
            (b"3", b"Contracts ("),
            (b"4", b"Accounts ("),
            (b"\r", b"Account Detail"),
            (b"\x1b", b"Accounts ("),
            (b"5", b"Blocks ("),
            (b"\r", b"Block Detail"),
            (b"\x1b", b"Blocks ("),
            (b"6", b"Transactions ("),
            (b"8", b"State Inspector ("),
            (b"1", b"Chain ID"),
            (b"7", b"Regenerate accounts"),
            (b"g", b"invalidate snapshots"),
            (b"y", b"10 funded"),
            # Change the configured gas limit, then mine a block from the
            # Blocks view. The mined row must show the new limit.
            (b"jjjj", b"Enter to edit"),
            (b"\r", b"Type gas limit"),
            (b"12000000", b"12000000_"),
            (b"\r", b"12,000,000"),
            (b"5", b"Blocks ("),
            (b"m", b"12.0M"),
            (b"9", b"Counter.sol"),
            # The bytecode pane is newly drawn. Status lines are incremental.
            (b"\r", b"0x60806040"),
        ]:
            os.write(master, key)
            expect(master, text, child)
        os.write(master, b"q")
        # Drain final redraws and terminal restoration while the process exits.
        deadline = time.monotonic() + 10
        while child.poll() is None and time.monotonic() < deadline:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    os.read(master, 65536)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    break
        if child.wait(timeout=1) != 0:
            raise AssertionError("The TUI did not exit cleanly")
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)
        os.close(master)


with tempfile.TemporaryDirectory(prefix="chop-tui-") as directory:
    (Path(directory) / "Counter.sol").write_text(
        "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0; contract Counter {}",
        encoding="utf-8",
    )
    check_tui(directory)
print("PASS: packaged TUI account regeneration, configured mining and Solidity compilation")
