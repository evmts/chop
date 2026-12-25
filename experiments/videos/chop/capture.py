"""Run the tutorial and the traced request against a built chop checkout.

    python3 capture.py /path/to/built/chop          # rewrite evidence/demo.json
    python3 capture.py /path/to/built/chop --check  # compare with evidence/demo.json

Starts one loopback node, stops it again, and touches no other network.
"""
import json
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
PORT = 18745
TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
FROM = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"  # public dev account 0
EMITTER = "0x5fbdb2315678afecb367f032d93f642f64180aa3"
# Event emitter bytecode from the project's own test, src/procedures/eth-events.test.ts
RUNTIME = "60206021600039600760005160206000a236601b5760006000a0005b60006000fd" + TOPIC[2:]
INIT = "0x6041600c60003960416000f3" + RUNTIME

VARS = {
    "RPC": f"http://127.0.0.1:{PORT}",
    "TOPIC": TOPIC,
    "EMITTER": EMITTER,
    "DEPLOY": json.dumps({"from": FROM, "data": INIT}, separators=(",", ":")),
    "FIRE": json.dumps({"from": FROM, "to": EMITTER}, separators=(",", ":")),
    "BREAK": json.dumps({"from": FROM, "to": EMITTER, "data": "0x01"}, separators=(",", ":")),
}
STEPS = [
    ("version", "chop --version"),
    ("chain", "chop chain-id -r $RPC"),
    ("topic", 'chop sig-event "Transfer(address,address,uint256)"'),
    ("deploy", 'chop rpc eth_sendTransaction "$DEPLOY" -r $RPC'),
    ("code", "chop code $EMITTER -r $RPC"),
    ("fire", 'TX=$(chop rpc eth_sendTransaction "$FIRE" -r $RPC)'),
    ("receipt", "chop receipt $TX -r $RPC"),
    ("logs", "chop logs --address $EMITTER --topic $TOPIC --from-block earliest -r $RPC"),
    ("break", 'BAD=$(chop rpc eth_sendTransaction "$BREAK" -r $RPC)'),
    ("bad_receipt", "chop receipt $BAD -r $RPC"),
    ("logs_after", "chop logs --address $EMITTER --from-block earliest -r $RPC --json | grep -o logIndex | wc -l"),
]


def rpc(method, *params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(VARS["RPC"], body, {"content-type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return json.load(opener.open(req, timeout=10))["result"]


def main(repo):
    cli = str(Path(repo).resolve() / "dist/bin/chop.js")
    node = subprocess.Popen(["node", cli, "node", "--port", str(PORT)], stdout=subprocess.DEVNULL)
    try:
        for _ in range(80):
            try:
                rpc("eth_chainId")
                break
            except OSError:
                time.sleep(0.25)
        # One shell, so $TX and $BAD carry over exactly as in the video.
        script = f'chop() {{ node "{cli}" "$@"; }}\n'
        script += "".join(f"{k}='{v}'\n" for k, v in VARS.items())
        for key, cmd in STEPS:
            script += f"echo '@@{key}'\n{cmd}\necho \"@@exit $?\"\n"
        out = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=120).stdout
        got = dict((k, (o.strip().splitlines(), int(e)))
                   for k, o, e in re.findall(r"@@(\w+)\n(.*?)@@exit (\d+)\n", out, re.S))
        steps = {k: {"cmd": c, "out": got[k][0], "exit": got[k][1]} for k, c in STEPS}
        sender = FROM.lower()
        gas = {}
        for name, nonce in (("fire", 1), ("break", 2)):
            h = f"{sender}{nonce:024x}"
            r, tr = rpc("eth_getTransactionReceipt", h), rpc("debug_traceTransaction", h)
            assert (r["status"] == "0x0") == tr["failed"]
            cost = {}
            for a, b in zip(tr["structLogs"], tr["structLogs"][1:] + [None]):
                spent = int(a["gas"], 16) - int(b["gas"], 16) if b else int(a["gasCost"], 16)
                cost[a["op"]] = cost.get(a["op"], 0) + spent
            log2, log0 = cost.pop("LOG2", 0), cost.pop("LOG0", 0)
            other, total = sum(cost.values()), int(r["gasUsed"], 16)
            gas[name] = {"total": total, "intrinsic": total - log2 - log0 - other, "log2": log2, "log0": log0,
                         "other": other, "status": r["status"], "logs": len(r["logs"]),
                         "logIndex": [x["logIndex"] for x in r["logs"]]}
        return {"steps": steps, "gas": gas}
    finally:
        node.terminate()
        node.wait(10)


if __name__ == "__main__":
    data = main(sys.argv[1])
    path = HERE / "evidence/demo.json"
    if "--check" in sys.argv:
        assert data == json.loads(path.read_text()), "output differs from evidence/demo.json"
        print("capture matches evidence/demo.json")
    else:
        path.write_text(json.dumps(data, indent=1) + "\n")
        print(json.dumps(data, indent=1))
