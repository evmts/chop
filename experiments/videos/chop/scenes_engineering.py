"""Video 3, engineering: one transaction, two events, eight files."""
from engine import BG, GOLD, INK, PANEL, RED, RULE, SOFT, TEAL, Scene, mix
from scenes_common import EX, GAS, PIN, title

STOPS = [("rpc/server.ts", "HTTP edge"), ("rpc/handler.ts", "JSON-RPC envelope"), ("procedures/router.ts", "method lookup"),
         ("procedures/eth.ts", "hex to bigint"), ("handlers/sendTransaction.ts", "rules and state"),
         ("evm/wasm.ts", "mini interpreter"), ("node/tx-pool.ts", "pending, receipts"), ("node/mining.ts", "build the block")]


def locator(s, i):
    """Where we are on the eight-stop route."""
    for j in range(8):
        x = 968 + j * 31
        s.rect(x, 74, 24, 7, RED if j == i else RULE, r=2)
    s.text(1209, 44, f"stop {i + 1} of 8", 19, c=SOFT, anchor="ra")


def s_title(s):
    title(s, "One transaction, two events", "Follow an eth_sendTransaction call through eight source files")


def pos(i):
    r, c = divmod(i, 4)
    return 72 + (c if r == 0 else 3 - c) * 289, 150 + r * 190


def s_map(s):
    s.heading("The route from HTTP to a mined block")
    bw, bh = 269, 104
    legs = [(0, i) for i in range(4)] + [(1, i) for i in range(4)]
    for i, (name, role) in enumerate(STOPS):
        beat, j = legs[i]
        k = s.p(beat, 0.3 + j * 0.7)
        x, y = pos(i)
        s.rect(x, y, bw, bh, PANEL, INK, 2, k)
        size = 15 if len(name) > 22 else 19
        s.text(x + 14, y + 20, name, size, "monob", TEAL, k, PANEL, max_w=bw - 22)
        s.text(x + 14, y + 58, role, 23, a=k, bg=PANEL, max_w=bw - 20)
        if i:
            px, py = pos(i - 1)
            q = s.p(beat, 0.05 + j * 0.7, 0.35)
            if py != y:
                s.arrow(x + bw / 2, py + bh, x + bw / 2, y - 3, RED, prog=q, lw=3)
            elif x > px:
                s.arrow(px + bw, y + bh / 2, x - 1, y + bh / 2, RED, prog=q, lw=3)
            else:
                s.arrow(px, y + bh / 2, x + bw + 1, y + bh / 2, RED, prog=q, lw=3)
    s.text(72, 482, "Request: call the emitter contract. Its bytecode runs LOG2, then LOG0.", 25, a=s.p(1, 3.2), max_w=1136)
    s.source("Paths are under src/ at commit " + PIN["sha"][:7])


def s_router(s):
    s.heading("The router is a table from name to function")
    locator(s, 2)
    s.code(72, 124, 700, EX["router"], s.p(0, 0.2), {196, 200}, s.p(0, 1.2), size=17)
    m = sorted(PIN["rpc_methods"].items(), key=lambda t: -t[1])
    k = s.p(1, 0.1)
    s.text(820, 126, f"{sum(PIN['rpc_methods'].values())} methods by prefix", 25, "bold", a=k)
    for i, (n, v) in enumerate(m):
        k, y = s.p(1, 0.2 + i * 0.12, 0.6), 176 + i * 40
        s.text(910, y, n + "_", 21, "mono", a=k, anchor="ra")
        s.rect(922, y + 2, v * 7.6 * k, 24, TEAL if n == "eth" else INK, r=2)
        s.text(932 + v * 7.6 * k, y + 1, str(v), 21, "bold", a=k)
    s.text(72, 440, "eth_sendTransaction  →  ethSendTransaction  →  sendTransactionHandler", 24, "mono", a=s.p(1, 1.2), max_w=1136)
    s.text(72, 486, "hardhat_ and ganache_ names resolve to their anvil_ twins on line 195.", 24, c=SOFT, a=s.p(1, 1.5), max_w=1136)
    s.source("Method counts: the methods table, src/procedures/router.ts lines 81 to 157")


def s_evm(s):
    s.heading("LOG2 turns stack values into an event")
    locator(s, 5)
    s.code(72, 116, 1136, EX["evm"], s.p(0, 0.1), {501}, s.p(1, 0.3), size=17)
    y = 392
    k = s.p(0, 0.8)
    s.text(72, y, "Stack, top first", 22, "bold", SOFT, k)
    items = [("0", "offset"), ("32", "size"), ("Transfer", "topic 0"), ("7", "topic 1")]
    for i, (v, n) in enumerate(items):
        k = s.p(0, 0.9 + i * 0.2)
        x, c = 72 + i * 150, SOFT if i < 2 else RED
        s.rect(x, y + 34, 138, 48, PANEL, c, 2, k)
        s.text(x + 69, y + 46, v, 21, "monob", a=k, bg=PANEL, anchor="ma")
        s.text(x + 69, y + 90, n, 20, c=c, a=k, anchor="ma")
    s.arrow(686, y + 58, 776, y + 58, RED, prog=s.p(1, 0.2), lw=3)
    k = s.p(1, 0.6)
    s.rect(790, y - 6, 418, 144, PANEL, INK, 2, k)
    for i, (a, b) in enumerate([("address", "the contract"), ("topics", "[Transfer, 7]"), ("data", "32 bytes of memory")]):
        s.text(810, y + 14 + i * 42, a, 21, "monob", TEAL, k, PANEL)
        s.text(930, y + 14 + i * 42, b, 22, a=k, bg=PANEL, max_w=268)
    s.source("This interpreter is TypeScript and covers a limited opcode set. The event is only in memory so far.")


def s_gate(s):
    s.heading("One line decides whether events survive")
    locator(s, 4)
    s.code(72, 116, 1136, EX["send"], s.p(0, 0.1), {178}, s.p(0, 1.4), size=18)
    for i, (t, a, b, c) in enumerate([("Success", "line 183 returns the logs", "receipt: 2 logs", TEAL),
                                      ("Revert", "halted carries logs: [ ]", "receipt: 0 logs", RED)]):
        k, x = s.p(1, 0.1 + i * 0.6), 72 + i * 578
        s.rect(x, 436, 558, 122, PANEL, c, 2, k)
        s.text(x + 20, 450, t, 26, "bold", c, k, PANEL)
        s.text(x + 20, 486, a, 23, a=k, bg=PANEL)
        s.text(x + 20, 518, b, 23, "bold", a=k, bg=PANEL)
    s.source("halted is defined on lines 153 to 160 of the same file")


def s_gas(s):
    s.heading("A discarded event still costs its gas")
    parts = [("log2", "LOG2", RED), ("log0", "LOG0", TEAL), ("other", "other opcodes", SOFT)]
    x0, scale = 230, 0.5
    s.text(72, 122, "Execution gas, after the intrinsic charge", 24, "bold", a=s.p(0, 0.1))
    lx = 620
    for key, n, c in parts:
        s.rect(lx, 126, 20, 20, c, a=s.p(0, 0.1), r=2)
        lx += 28 + s.text(lx + 28, 123, n, 22, a=s.p(0, 0.1)) + 32
    for i, (key, name) in enumerate([("fire", "Success"), ("break", "Revert")]):
        g, y = GAS[key], 178 + i * 124
        k = s.p(0, 0.4 + i * 0.7, 0.9)
        s.text(72, y + 18, name, 28, "bold", a=k)
        x = x0
        for pk, _, c in parts:
            w = g[pk] * scale * k
            if not w:
                continue
            s.rect(x, y, w, 68, c, r=0)
            if g[pk] > 300:
                s.text(x + w / 2, y + 20, f"{g[pk]:,}", 25, "bold", "#FFFFFF", k if w > 80 else 0, c, "ma")
            x += w
        ex = g["log2"] + g["log0"] + g["other"]
        s.text(x + 14, y + 20, f"{ex:,}", 25, "bold", a=k)
        s.text(x0, y + 76, f"plus {g['intrinsic']:,} intrinsic = {g['total']:,} gas used, {g['logs']} logs kept", 22, c=SOFT, a=k)
    k = s.p(1, 0.1)
    s.rect(72, 446, 1136, 106, PANEL, RULE, a=k)
    s.text(94, 460, "LOG2 price in this interpreter", 24, "bold", a=k, bg=PANEL)
    s.text(94, 502, "375 base  +  375 × 2 topics  +  8 × 32 bytes  =  1,381", 25, "mono", a=k, bg=PANEL, max_w=1090)
    s.source("Measured with receipts and debug_traceTransaction on the same two calls. Not a mainnet comparison.")


def s_mine(s):
    s.heading("Mining stamps each event with its position")
    locator(s, 7)
    s.code(72, 116, 640, EX["mining"], s.p(0, 0.1), {204}, s.p(0, 1.2), size=18)
    for i, (n, d) in enumerate([("LOG2", "Transfer, 7"), ("LOG0", "no topics")]):
        k, y = s.p(1, 0.1 + i * 0.6), 150 + i * 130
        s.rect(770, y, 438, 104, PANEL, INK, 2, k)
        s.text(790, y + 16, n, 25, "bold", a=k, bg=PANEL)
        s.text(880, y + 18, d, 23, c=SOFT, a=k, bg=PANEL)
        s.text(790, y + 58, f"block 2, logIndex {int(GAS['fire']['logIndex'][i], 16)}", 24, "monob", RED, k, PANEL)
    s.text(72, 500, "The counter belongs to the block, so numbering runs on across transactions.", 25, a=s.p(1, 1.5), max_w=1136)
    s.source("logIndex starts at 0 on line 179, outside the transaction loop. Automine runs this step at once.")


def s_logs(s):
    s.heading("Reading back needs an ownership check")
    s.code(72, 116, 1136, EX["logs"], s.p(0, 0.1), {128}, s.p(0, 1.2), size=17)
    k = s.p(1, 0.1)
    s.text(72, 412, "Why line 128 exists", 25, "bold", a=k)
    steps = ["hash = sender + nonce", "evm_revert rewinds the nonce", "a new block reuses the hash"]
    for i, t in enumerate(steps):
        k, x = s.p(1, 0.3 + i * 0.6), 72 + i * 390
        s.rect(x, 452, 356, 62, PANEL, GOLD, 2, k)
        s.text(x + 178, 469, t, 23, a=k, bg=PANEL, anchor="ma", max_w=340)
        if i:
            s.arrow(x - 34, 483, x - 3, 483, GOLD, prog=k)
    s.source("Hash rule: computeTxHash in sendTransaction.ts, lines 60 to 65. The reason is stated in the comment on lines 126 to 127.")


def s_end(s):
    s.heading("Events are kept in three steps")
    rows = [("Emit", "wasm.ts", "collects logs in memory"), ("Keep", "sendTransaction.ts", "drops them unless the call succeeded"),
            ("Place", "mining.ts", "adds block, transaction and index")]
    for i, (a, f, b) in enumerate(rows):
        k, y = s.p(0, 0.2 + i * 0.6), 138 + i * 92
        s.text(72, y, a, 34, "bold", RED, k)
        s.text(220, y + 8, f, 23, "monob", TEAL, k)
        s.text(520, y + 6, b, 26, a=k, max_w=688)
        s.line(72, y + 62, 72 + 1136 * k, y + 62, RULE, 1.5)
    k = s.p(1, 0.1)
    s.text(72, 440, "Try it", 25, "bold", a=k)
    s.text(72, 478, "bunx vitest run src/procedures/eth-events.test.ts", 24, "mono", a=k)
    s.source("Source and tests at commit " + PIN["sha"][:7])


SCENES = [
    Scene("title", s_title, ["A contract call emits two events. We follow that one request through Chop's source."]),
    Scene("map", s_map, [
        "It arrives over HTTP, is unwrapped as JSON-RPC, matched to a method and given typed values.",
        "A handler applies the rules, runs the bytecode, queues the transaction and mines a block."]),
    Scene("router", s_router, [
        "The router finds the method in a plain table. Unknown names become typed errors.",
        "Of its 69 methods, ours leads to the handler that does the real work."]),
    Scene("evm", s_evm, [
        "The interpreter reaches LOG2. It takes a memory range and two topics from the stack.",
        "It appends a log entry to an array and returns the gas cost. Nothing is saved yet."]),
    Scene("gate", s_gate, [
        "Back in the handler, line 178 is the gate. A failed run returns an outcome with no logs.",
        "So a reverted call can emit an event as it runs, yet its receipt shows none."]),
    Scene("gas", s_gas, [
        "We measured both paths. The reverted call still pays 1,381 gas for the event it lost.",
        "The formula explains that price: a base fee, a fee per topic and a fee per byte."]),
    Scene("mine", s_mine, [
        "Mining copies each surviving log into the receipt and gives it an index.",
        "Our two events become log 0 and log 1 of block 2."]),
    Scene("logs", s_logs, [
        "A log query reads receipts block by block. Line 128 skips any that another block owns.",
        "That matters after a rewind: the same sender and nonce produce the same hash again."]),
    Scene("end", s_end, [
        "Emit, keep, place: three files decide what your event query returns.",
        "The project's own event tests cover this path, including reverts and reused hashes."]),
]
