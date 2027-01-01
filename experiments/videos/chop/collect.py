"""Collect the state figures and source excerpts from primary sources.

    python3 collect.py /path/to/chop.git          # rewrite evidence/state.json, evidence/excerpts.json
    python3 collect.py /path/to/chop.git --check  # compare the parts fixed by the pinned commit

The argument is any clone holding the pinned commit (bare is fine).
Uses anonymous git and registry.npmjs.org only.
"""
import collections
import datetime
import json
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
SHA = "ea9360ce1f285c2147d48a23c9946cb9db4c3025"
SNAPSHOTS = ["fd3344d7", "b9bccad7", "9c9c902f", SHA]
EXCERPTS = {
    "router": ("src/procedures/router.ts", 195, 200),
    "send": ("src/handlers/sendTransaction.ts", 176, 183),
    "evm": ("src/evm/wasm.ts", 496, 502),
    "mining": ("src/node/mining.ts", 198, 206),
    "logs": ("src/handlers/getLogs.ts", 128, 135),
}


def git(repo, *a):
    return subprocess.check_output(["git", "-C", repo, *a], text=True)


def pinned(repo):
    months = collections.Counter(git(repo, "log", SHA, "--format=%ad", "--date=format:%Y-%m").split())
    snaps = []
    for c in SNAPSHOTS:
        files = [f for f in git(repo, "ls-tree", "-r", "--name-only", c).splitlines() if not f.startswith("ui/")]
        test = sum(f.endswith(".test.ts") for f in files)
        snaps.append({"commit": c[:8], "date": git(repo, "log", "-1", "--format=%cs", c).strip(),
                      "go": sum(f.endswith(".go") for f in files), "zig": sum(f.endswith(".zig") for f in files),
                      "ts": sum(f.endswith(".ts") for f in files) - test, "test": test})
    router = git(repo, "show", f"{SHA}:src/procedures/router.ts")
    methods = collections.Counter(re.findall(r"^\t([a-z0-9]+)_\w+: ", router, re.M))
    tools = sum(git(repo, "show", f"{SHA}:{f}").count("server.tool(") + git(repo, "show", f"{SHA}:{f}").count("registerTool(")
                for f in git(repo, "ls-tree", "-r", "--name-only", SHA, "src/mcp/tools").splitlines()
                if not f.endswith(".test.ts"))
    return {"sha": SHA, "commit_date": git(repo, "log", "-1", "--format=%cI", SHA).strip(),
            "commits": sum(months.values()), "months": dict(sorted(months.items())),
            "snapshots": snaps, "rpc_methods": dict(sorted(methods.items())), "mcp_tools": tools}


def excerpts(repo):
    out = {}
    for k, (f, a, b) in EXCERPTS.items():
        lines = git(repo, "show", f"{SHA}:{f}").splitlines()[a - 1 : b]
        cut = min(len(x) - len(x.lstrip("\t")) for x in lines if x.strip())
        out[k] = {"file": f, "start": a, "lines": [x[cut:].replace("\t", "  ") for x in lines]}
    return out


def npm(name):
    try:
        d = json.load(urllib.request.urlopen("https://registry.npmjs.org/" + name.replace("/", "%2f"), timeout=30))
    except urllib.error.HTTPError as e:
        return {"status": e.code}
    v = d["dist-tags"]["latest"]
    return {"status": 200, "latest": v, "published": d["time"][v][:10], "versions": len(d["versions"])}


def dated():
    def tags(repo):
        o = subprocess.check_output(["git", "ls-remote", "--tags", "--refs", f"https://github.com/{repo}"], text=True)
        return [x.split("refs/tags/")[1] for x in o.splitlines()]

    fnd = max((t for t in tags("foundry-rs/foundry") if re.fullmatch(r"v\d+\.\d+\.\d+", t)),
              key=lambda t: [int(n) for n in t[1:].split(".")])
    return {"checked": datetime.datetime.now(datetime.timezone.utc).date().isoformat(),
            "chop_tags": len(tags("evmts/chop")), "chop_npm": npm("@tevm/chop"),
            "foundry_tag": fnd, "hardhat": npm("hardhat"), "ganache": npm("ganache")}


if __name__ == "__main__":
    repo = sys.argv[1]
    s, e = HERE / "evidence/state.json", HERE / "evidence/excerpts.json"
    if "--check" in sys.argv:
        assert json.loads(s.read_text())["pinned"] == pinned(repo), "pinned state figures differ"
        assert json.loads(e.read_text()) == excerpts(repo), "source excerpts differ"
        print("state figures and excerpts match", SHA)
    else:
        data = {"pinned": pinned(repo), "dated": dated()}
        # Tag date needs an object fetch: git fetch --depth 1 <foundry> refs/tags/<tag>; git log -1 --format=%cI FETCH_HEAD
        data["dated"]["foundry_commit_date"] = sys.argv[2] if len(sys.argv) > 2 else None
        s.write_text(json.dumps(data, indent=1) + "\n")
        e.write_text(json.dumps(excerpts(repo), indent=1) + "\n")
        print(json.dumps(data))
