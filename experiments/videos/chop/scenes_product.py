"""Video 2, product: did my event really fire?"""
from engine import GOLD, INK, PANEL, RED, RULE, SOFT, TEAL, Scene
from scenes_common import STEPS, short, title

LIGHT, DIM, OK, BAD = "#FFFFFF", "#AFC0CC", "#7FD6B4", "#FF9A7D"


def out(s, x, y, line, k, c=DIM, f="mono", size=20):
    s.text(x, y, line, size, f, c, k, INK, max_w=1096)


def cmd_of(key):
    return STEPS[key]["cmd"]


def field(key, name):
    return next(ln.split(":", 1)[1].strip() for ln in STEPS[key]["out"] if ln.startswith(name))


def s_title(s):
    title(s, "Did my event really fire?", "Test a contract event on your own machine: no testnet, no wallet, no explorer")


def s_node(s):
    s.heading("Start a private chain")
    s.term(72, 124, 1136, 250, s.p(0, 0, 0.3))
    s.cmd(92, 146, "chop node --port 18745", 0, 0.4)
    k = s.p(0, 1.3)
    out(s, 92, 182, "Listening on http://127.0.0.1:18745", k)
    s.cmd(92, 250, cmd_of("chain"), 1, 0.3)
    out(s, 92, 286, STEPS["chain"]["out"][0], s.p(1, 1.3), OK, "monob")
    k = s.p(1, 1.6)
    s.text(72, 404, "31337 is the default local chain ID, so the node is up.", 26, "bold", a=k)
    s.text(72, 444, "Ten funded test accounts are ready. Their keys are public: never use them for real money.", 24, c=SOFT, a=k, max_w=1136)
    s.source("Run from a source build. $RPC is http://127.0.0.1:18745")


def s_topic(s):
    s.heading("Work out what to look for")
    s.term(72, 124, 1136, 118, s.p(0, 0, 0.3))
    s.cmd(92, 146, cmd_of("topic"), 0, 0.4)
    out(s, 92, 186, STEPS["topic"]["out"][0], s.p(0, 1.9), OK)
    k = s.p(1, 0.1)
    s.text(72, 286, "Event signature", 22, "bold", SOFT, k)
    s.text(72, 316, "Transfer(address,address,uint256)", 24, "mono", a=k)
    s.arrow(560, 332, 720, 332, RED, prog=s.p(1, 0.5))
    s.text(640, 294, "keccak256", 21, c=SOFT, a=s.p(1, 0.5), anchor="ma")
    k = s.p(1, 0.9)
    s.text(748, 286, "Topic 0, its fingerprint", 22, "bold", SOFT, k)
    s.text(748, 316, short(STEPS["topic"]["out"][0], 10, 8), 24, "monob", RED, k)
    s.text(72, 420, "Save it as $TOPIC. The filter in a later step uses this exact value.", 26, a=s.p(1, 1.4), max_w=1136)


def s_deploy(s):
    s.heading("Deploy a tiny event emitter")
    s.term(72, 124, 1136, 190, s.p(0, 0, 0.3))
    s.cmd(92, 146, cmd_of("deploy"), 0, 0.4)
    out(s, 92, 180, short(STEPS["deploy"]["out"][0], 14, 8) + "   transaction hash", s.p(0, 1.7))
    s.cmd(92, 232, cmd_of("code"), 1, 0.2)
    out(s, 92, 266, short(STEPS["code"]["out"][0], 34, 8) + "   code is installed", s.p(1, 1.2), OK)
    k = s.p(0, 2.0)
    s.text(72, 346, "What the contract does when called", 25, "bold", a=k)
    for i, (a, b) in enumerate([("No call data", "emit two events, then stop"), ("Any call data", "emit one event, then revert")]):
        k = s.p(0, 2.4 + i * 0.4)
        y = 392 + i * 58
        s.rect(72, y, 220, 44, PANEL, RULE, a=k)
        s.text(182, y + 9, a, 23, "bold", a=k, bg=PANEL, anchor="ma")
        s.arrow(304, y + 22, 372, y + 22, RED, prog=k)
        s.text(390, y + 9, b, 24, a=k)
    s.source("Bytecode from the project's own test, src/procedures/eth-events.test.ts. $DEPLOY holds the sender and that bytecode.")


def receipt(s, key, y, beat, d, good):
    c = OK if good else BAD
    for i, name in enumerate(["Status", "Block", "Gas Used", "Logs"]):
        k = s.p(beat, d + i * 0.2)
        hot = name in ("Status", "Logs")
        out(s, 92, y + i * 32, f"{name + ':':<14}{field(key, name)}", k, c if hot else DIM, "monob" if hot else "mono")


def s_fire(s):
    s.heading("Call it, then read the receipt")
    s.term(72, 124, 1136, 270, s.p(0, 0, 0.3))
    s.cmd(92, 146, cmd_of("fire"), 0, 0.4)
    s.cmd(92, 190, cmd_of("receipt"), 1, 0.2)
    receipt(s, "receipt", 230, 1, 1.0, True)
    k = s.p(1, 2.0)
    s.text(72, 424, "Two lines to check", 25, "bold", a=k)
    s.text(72, 462, "Status is Success, and Logs is 2: both events were recorded.", 25, a=k, max_w=1136)
    s.source("Fields shown: status, block, gas and logs. $FIRE holds the sender and the contract address.")


def s_logs(s):
    s.heading("Ask for that one event by name")
    s.term(72, 124, 1136, 214, s.p(0, 0, 0.3))
    s.cmd(92, 146, cmd_of("logs"), 0, 0.4)
    lines = STEPS["logs"]["out"]
    for i, ln in enumerate(lines[:4]):
        a, b = ln.split(":", 1)
        out(s, 92, 186 + i * 32, f"{a + ':':<10}{short(b.strip(), 18, 8)}", s.p(0, 2.0 + i * 0.2), OK if i in (1, 2) else DIM)
    k = s.p(1, 0.1)
    s.text(72, 370, "Two events recorded, one matches the filter", 25, "bold", a=k)
    for i, (t, d) in enumerate([("Event 0", "topics: Transfer, 7"), ("Event 1", "no topics at all")]):
        y = 414 + i * 66
        s.rect(72, y, 500, 52, PANEL, RULE, a=k)
        s.text(92, y + 13, t, 23, "bold", a=k, bg=PANEL)
        s.text(212, y + 13, d, 23, c=SOFT, a=k, bg=PANEL)
        q = s.p(1, 0.7 + i * 0.5)
        s.arrow(584, y + 26, 680, y + 26, TEAL if i == 0 else SOFT, prog=q)
        s.text(700, y + 13, "returned" if i == 0 else "filtered out", 24, "bold", TEAL if i == 0 else SOFT, q)


def s_break(s):
    s.heading("Now make it fail on purpose")
    s.term(72, 124, 1136, 330, s.p(0, 0, 0.3))
    s.cmd(92, 146, cmd_of("break"), 0, 0.4)
    s.cmd(92, 186, cmd_of("bad_receipt"), 0, 1.7)
    receipt(s, "bad_receipt", 224, 0, 2.4, False)
    s.cmd(92, 372, cmd_of("logs_after"), 1, 0.2, size=18)
    out(s, 92, 408, STEPS["logs_after"]["out"][0], s.p(1, 2.0), OK, "monob")
    s.text(72, 484, "Reverted, zero logs, and the contract's total is still 2.", 26, "bold", a=s.p(1, 2.3), max_w=1136)
    s.source("$BREAK is the same call with one byte of data, which takes the contract's revert path.")


def s_end(s):
    s.heading("You know it worked when all four hold")
    rows = [("chain-id prints 31337", "the node is answering"),
            ("Status: Success, Logs: 2", "the call ran and both events were kept"),
            ("The topic filter returns one entry", "it is the event you named"),
            ("The failing call adds nothing", "a revert discards its events")]
    for i, (a, b) in enumerate(rows):
        k, y = s.p(0, 0.3 + i * 0.5), 138 + i * 72
        s.line(76, y + 17, 76 + 8 * k, y + 27, TEAL, 4)
        s.line(84, y + 27, 84 + 16 * k, y + 27 - 20 * k, TEAL, 4)
        s.text(122, y, a, 27, "bold", a=k)
        s.text(640, y + 1, b, 25, c=SOFT, a=k, max_w=568)
    k = s.p(1, 0.1)
    s.rect(72, 446, 1136, 108, PANEL, RULE, a=k)
    s.text(94, 462, "Know the limit", 25, "bold", GOLD, k, PANEL)
    s.text(94, 502, "The built-in node runs a limited opcode set. For compiled Solidity, point -r at a local Anvil.", 24, a=k, bg=PANEL, max_w=1090)
    s.source("Limit stated in README.md, Local Devnet section")


SCENES = [
    Scene("title", s_title, ["Your contract should emit an event. Here is how to prove it with Chop, using only your own machine."]),
    Scene("node", s_node, [
        "First, start the built-in development node. It listens only on your computer.",
        "In a second terminal, ask for the chain ID. An answer of 31337 means the node is ready."]),
    Scene("topic", s_topic, [
        "Next, turn the event signature into the value that Ethereum stores in the log.",
        "That value is a hash of the signature. Every Transfer event carries it as its first topic."]),
    Scene("deploy", s_deploy, [
        "Deploy the contract by sending its bytecode. This one can either emit two events, or emit one and revert.",
        "Reading the code back confirms that the contract is installed at its address."]),
    Scene("fire", s_fire, [
        "Now call the contract with no data, and keep the transaction hash.",
        "The receipt is your first proof. It reports success, and it counts two logs."]),
    Scene("logs", s_logs, [
        "Then filter by contract address and topic. Chop returns the Transfer event, with 7 as its second topic.",
        "The second event has no topics, so the filter leaves it out. That shows the filter is working."]),
    Scene("break", s_break, [
        "A good test can also fail. Send one byte of data and the contract reverts: zero logs this time.",
        "Count the contract's logs again. There are still two, so the failed call left nothing behind."]),
    Scene("end", s_end, [
        "Those four checks tell you that the event fired, and that you would notice if it had not.",
        "For real compiled contracts, run the same query commands against a local Anvil node."]),
]
