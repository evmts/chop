"""Video 1, state: built and tested, not yet shipped."""
from engine import GOLD, INK, PANEL, RED, RULE, SOFT, TEAL, Scene
from scenes_common import DATED, PIN, TESTS, title

SHA7 = PIN["sha"][:7]


def s_title(s):
    title(s, "Built and tested, but not yet shipped", "Project state on 25 December 2026, from git history and the npm registry")


def s_what(s):
    s.heading("One Ethereum toolkit with four ways in")
    n = sum(PIN["rpc_methods"].values())
    rows = [("Command line", "cast-style commands: hash, encode, decode, query"),
            ("Terminal UI", "browse blocks, accounts, contracts and storage"),
            ("Development node", f"{n} JSON-RPC methods on a local, in-memory chain"),
            ("MCP server", f"{PIN['mcp_tools']} tools that AI coding agents can call")]
    for i, (a, b) in enumerate(rows):
        k, y = s.p(0, 0.3 + i * 0.35), 136 + i * 72
        s.text(72, y, a, 28, "bold", a=k)
        s.text(380, y + 2, b, 25, c=SOFT, a=k, max_w=830)
        s.line(72, y + 50, 72 + 1136 * k, y + 50, RULE, 1.5)
    k = s.p(1, 0.1)
    s.text(72, 442, "Intended users, from the product document", 24, "bold", a=k)
    s.text(72, 480, "Solidity developers, security researchers, protocol engineers, AI agents, CI pipelines", 24, a=k, max_w=1136)
    s.source(f"Sources: router.ts, src/mcp/tools, docs/prd.md section 3, at commit {SHA7}")


MONTHS = [(y, m) for y, a, b in ((2025, 10, 12), (2026, 1, 12)) for m in range(a, b + 1)]
NAMES = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()


def s_commits(s):
    s.heading("239 of 357 commits landed in one month")
    x0, base, top, step = 84, 500, 170, 75
    for i, (y, m) in enumerate(MONTHS):
        v = PIN["months"].get(f"{y}-{m:02}", 0)
        k = s.p(0, 0.3 + i * 0.05, 0.6)
        h = (base - top) * v / 239 * k
        x = x0 + i * step
        s.rect(x, base - h, 48, h, RED if v == 239 else INK, r=2)
        s.text(x + 24, base - h - 30 if v else base - 30, str(v), 20, "bold" if v else "sans",
               INK if v else SOFT, k, anchor="ma")
        s.text(x + 24, base + 10, NAMES[m - 1], 19, c=SOFT, anchor="ma")
        if m in (1, 10) and (y, m) in ((2025, 10), (2026, 1)):
            s.text(x + 24, base + 34, str(y), 19, "bold", SOFT, anchor="ma")
    s.line(72, base, 1208, base, INK, 1.5)
    k = s.p(1, 0.1)
    gx = x0 + 5 * step
    s.line(gx, 420, gx + (7 * step + 48) * k, 420, GOLD, 3)
    s.text(gx + (7 * step + 48) / 2, 380, "eight months without a commit", 24, "bold", GOLD, k, anchor="ma")
    s.source(f"Source: git log at {SHA7}, commits per month by author date")


def s_rewrite(s):
    s.heading("Rewritten twice: Go, then Zig, then TypeScript")
    keys = [("go", "Go", GOLD), ("zig", "Zig", SOFT), ("ts", "TypeScript", TEAL), ("test", "TypeScript tests", INK)]
    lx = 72
    for key, name, c in keys:
        s.rect(lx, 128, 20, 20, c, a=s.p(0, 0.2), r=2)
        lx += 30 + s.text(lx + 28, 125, name, 22, a=s.p(0, 0.2)) + 34
    labels = ["26 Oct 2025", "21 Dec 2025", "24 Feb 2026", "24 Dec 2026"]
    for i, sn in enumerate(PIN["snapshots"]):
        beat, delay = (0, 0.5 + i * 0.6) if i < 2 else (1, 0.2 + (i - 2) * 0.7)
        k, y = s.p(beat, delay, 0.7), 186 + i * 88
        s.text(72, y + 12, labels[i], 25, "bold", a=k)
        x = 260
        for key, _, c in keys:
            v = sn[key]
            if not v:
                continue
            w = v * 2.3 * k
            s.rect(x, y, w, 50, c, r=2)
            if w > 44:
                s.text(x + w / 2, y + 12, str(v), 22, "bold", "#FFFFFF", k, c, "ma")
            elif v < 20:
                s.text(x + w + 8, y + 12, str(v), 22, "bold", a=k)
            x += w + 3
    s.text(72, 526, f"Unit tests, our run: {TESTS['passed']:,} passed, {TESTS['failed']} failed. Those {TESTS['failed']} query a website "
           "we could not reach.", 24, a=s.p(1, 1.9), max_w=1136)
    s.source("Source: git ls-tree file counts at four commits, excluding the separate ui/ debugger")


def s_adopt(s):
    s.heading("No public adoption figure could be confirmed")
    rows = [("npm package @tevm/chop", "not in the registry (404)", RED, 0, 0.3),
            ("Git tags in the repository", f"{DATED['chop_tags']}", RED, 0, 0.7),
            ("Release workflow", "runs only when a version tag is pushed", INK, 0, 1.1),
            ("Downloads", "unavailable: nothing published to count", GOLD, 1, 0.1),
            ("Stars, forks and issue counts", "unavailable: GitHub refused our requests", GOLD, 1, 0.4),
            ("Active users", "unavailable: no source found", GOLD, 1, 0.7)]
    for i, (a, b, c, beat, d) in enumerate(rows):
        k, y = s.p(beat, d), 134 + i * 70
        s.text(72, y, a, 26, a=k)
        s.text(560, y, b, 26, "bold", c, k, max_w=648)
        s.line(72, y + 48, 72 + 1136 * k, y + 48, RULE, 1.5)
    s.source("Sources: registry.npmjs.org, git ls-remote, .github/workflows/release.yml, checked 25 Dec 2026")


def s_rivals(s):
    s.heading("The established tools are shipping releases")
    x0, x1 = 380, 1150

    def px(y, m, d):
        return x0 + (x1 - x0) * ((y - 2023) * 12 + m - 1 + d / 31 - 11) / 37

    for y in (2024, 2025, 2026):
        s.line(px(y, 1, 1), 150, px(y, 1, 1), 352, RULE, 1.5)
        s.text(px(y, 1, 1), 358, f"Jan {y}", 19, c=SOFT, anchor="ma")
    rows = [("Foundry", "v1.11.0", "17 Dec 2026", (2026, 12, 17), TEAL),
            ("Hardhat", "3.25.0", "9 Dec 2026", (2026, 12, 9), TEAL),
            ("Ganache", "7.9.2", "21 Dec 2023", (2023, 12, 21), SOFT)]
    for i, (n, v, date, dd, c) in enumerate(rows):
        k, y = s.p(0, 0.3 + i * 0.4), 180 + i * 72
        s.text(72, y - 17, n, 28, "bold", a=k)
        x = px(*dd)
        s.line(x0 - 20, y, x1, y, RULE, 1.5)
        s.dot(x, y, 9 * k, c)
        left = x > 700
        s.text(x - 20 if left else x + 20, y - 34, f"{v}, {date}", 21, a=k, anchor="ra" if left else "la")
    k = s.p(1, 0.1)
    y = 426
    s.text(72, y - 17, "Chop", 28, "bold", RED, k)
    s.text(x0 - 20, y - 15, "0.1.0 in package.json, no release tag", 24, "bold", RED, k)
    k = s.p(2, 0.1)
    s.rect(72, 488, 1136, 72, PANEL, RULE, a=k)
    s.text(92, 510, "Chop's README sends full Solidity work to Anvil, Foundry's own node.", 25, a=k, bg=PANEL, max_w=1090)
    s.source("Sources: tag commit date (Foundry), npm publish dates (Hardhat, Ganache), chop README")


def s_end(s):
    s.heading("Three signals would change this picture")
    rows = [("A first version tag", "The workflow would then build an archive and publish it to npm."),
            ("Full EVM execution, issue #30", "Today the node runs a limited set of opcodes."),
            ("A first download count", "Until then, activity in the repository is not evidence of use.")]
    for i, (a, b) in enumerate(rows):
        k, y = s.p(0, 0.3 + i * 0.6), 146 + i * 128
        s.rect(72, y, 6, 84 * k, RED, r=0)
        s.text(100, y + 2, a, 31, "bold", a=k)
        s.text(100, y + 48, b, 25, c=SOFT, a=k, max_w=1100)
    s.source(f"Sources: release.yml and README.md at commit {SHA7}")


SCENES = [
    Scene("title", s_title, ["Chop is an Ethereum development toolkit. This is where the project stands in late December 2026."]),
    Scene("what", s_what, [
        "It combines a command line, a terminal interface, a local development node and a server for AI agents.",
        "The product document names its intended users. That is a target, not a measurement of who uses it."]),
    Scene("commits", s_commits, [
        "The history holds 357 commits since October 2025, and two thirds of them date from February 2026.",
        "Eight quiet months followed. Work resumed in November, and the latest commit is from 24 December."]),
    Scene("rewrite", s_rewrite, [
        "The first version was written in Go. By December 2025 that code was gone and Zig had replaced it.",
        "February brought the current TypeScript version, which now has more test files than source files."]),
    Scene("adopt", s_adopt, [
        "Shipping is the gap. The npm package does not exist yet, and the repository has no version tags.",
        "So there are no downloads to count, and we could not read stars or issues. We leave those blank."]),
    Scene("rivals", s_rivals, [
        "Foundry and Hardhat both have versions from this month. Ganache last published three years ago.",
        "Chop is still at 0.1.0, unreleased, so for now you build it from source.",
        "It also complements them: its README recommends Anvil when you need complete contract execution."]),
    Scene("end", s_end, [
        "Watch for a first tag, for full EVM execution, and for a real download count.",
        "Until those arrive, treat Chop as an active, well-tested project with no confirmed adoption."]),
]
