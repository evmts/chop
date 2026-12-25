// Self-contained checks: CHOP_DIR=<chop checkout with dependencies> node --test test.mjs
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { ACCOUNTS, Devnet } from "./devnet.mjs"
import { EngineLimitError, Evm, bytes, hex, word } from "./evm.mjs"
import { encode } from "./lib.mjs"
import { compile } from "./sol.mjs"

const fixture = fileURLToPath(new URL("./fixtures/Shop.sol", import.meta.url))
const optimized = compile(fixture), plain = compile(fixture, { optimize: false })
const [A, B] = ACCOUNTS
const MAX = (1n << 256n) - 1n, MIN = 1n << 255n
const op = (h) => Buffer.from(h.replace(/\s/g, ""), "hex")
const push = (v) => `7f${v.toString(16).padStart(64, "0")}`
const RETURN_TOP = "5f52 6020 5f f3"
const run = (net, code, extra = {}) => net.call({ from: A, data: op(code), ...extra })
const top = (code) => { const r = run(new Devnet(), code + RETURN_TOP); assert.ok(r.success, r.error); return BigInt(hex(r.output)) }
const shop = (artifacts = optimized) => {
	const net = new Devnet({ artifacts })
	const at = (name) => { const r = net.send({ from: A, data: artifacts.find((a) => a.name === name).init }); assert.ok(r.success); return r }
	const send = (to, sig, args = [], value = 0n, from = B) => net.send({ from, to, value, data: bytes(encode(sig, args)) })
	const read = (to, sig, args = []) => { const r = net.call({ to, data: bytes(encode(sig, args)) }); assert.ok(r.success); return BigInt(hex(r.output)) }
	return { net, at, send, read }
}

test("word arithmetic agrees with BigInt on boundary values", () => {
	const W = (v) => BigInt.asUintN(256, v), S = (v) => BigInt.asIntN(256, v)
	const abs = (v) => (v < 0n ? -v : v)
	const ops = {
		"01": (a, b) => a + b, "02": (a, b) => a * b, "03": (a, b) => a - b, "04": (a, b) => (b ? a / b : 0n), "06": (a, b) => (b ? a % b : 0n),
		"05": (a, b) => (b ? S(a) / S(b) : 0n), "07": (a, b) => (b ? S(a) % abs(S(b)) : 0n), "10": (a, b) => BigInt(a < b), "13": (a, b) => BigInt(S(a) > S(b)),
		"1b": (a, b) => (a < 256n ? b << a : 0n), "1c": (a, b) => (a < 256n ? b >> a : 0n), "1d": (a, b) => S(b) >> (a < 256n ? a : 255n),
	}
	const values = [0n, 1n, 2n, 31n, 255n, 256n, (1n << 32n) - 1n, 1n << 64n, (1n << 128n) - 1n, (1n << 128n) + 1n, MIN - 1n, MIN, MIN + 1n, MAX - 1n, MAX, 0xffffffff00000001n << 160n]
	const net = new Devnet()
	for (const [code, f] of Object.entries(ops)) for (const a of values) for (const b of values) {
		const r = run(net, push(b) + push(a) + code + RETURN_TOP)
		assert.equal(BigInt(hex(r.output)), W(f(a, b)), `op ${code} ${a} ${b}`)
	}
	for (const a of values) for (const b of values) for (const m of [0n, 1n, 3n, (1n << 128n) + 1n, MAX]) {
		assert.equal(BigInt(hex(run(net, push(m) + push(b) + push(a) + "09" + RETURN_TOP).output)), m ? (a * b) % m : 0n)
		assert.equal(BigInt(hex(run(net, push(m) + push(b) + push(a) + "08" + RETURN_TOP).output)), m ? (a + b) % m : 0n)
	}
})

test("block environment is visible to contracts", () => {
	const net = new Devnet({ timestamp: 1_700_000_000n })
	const get = (o) => BigInt(hex(run(net, o + RETURN_TOP).output))
	assert.equal(get("42"), 1_700_000_000n)
	assert.equal(get("43"), 0n)
	assert.equal(get("45"), 30_000_000n)
	assert.equal(get("46"), 31337n)
	assert.equal(get("48"), 1_000_000_000n)
	const parent = net.head.hash
	net.mine(); net.mine()
	assert.equal(get("5f40"), BigInt(parent)) // BLOCKHASH(0)
	assert.equal(get("600240"), 0n) // the current block has no hash yet
	assert.equal(top("6005600401"), 9n)
})

test("a compiled contract system behaves like Solidity says", () => {
	const { net, at, send, read } = shop()
	const till = at("Till").created
	const ledger = `0x${read(till, "ledger()").toString(16).padStart(40, "0")}`
	const bought = send(till, "buy(uint256)", [5], 15n)
	// Gas recorded from Anvil 1.7.1 (Prague) for the same bytecode.
	assert.deepEqual([bought.success, bought.gasUsed, bought.logs.length], [true, 124997n, 1])
	assert.equal(read(ledger, "balanceOf(address)", [B]), 5n)
	assert.equal(net.evm.account(till).balance, 15n)
	const before = net.evm.account(B).balance
	const failed = send(till, "buy(uint256)", [5], 14n)
	assert.equal(failed.success, false)
	assert.equal(net.evm.account(B).balance, before - failed.gasUsed * net.baseFee) // only the fee is lost
	assert.equal(read(till, "sold()"), 5n)
})

test("failures name the source statement, with and without the optimizer", () => {
	for (const artifacts of [optimized, plain]) {
		const { net, at, send } = shop(artifacts)
		const till = at("Till").created, lab = at("Lab").created
		const why = (...a) => { const r = send(...a); assert.equal(r.success, false); return net.explain(r) }
		assert.match(why(till, "buy(uint256)", [5], 14n), /^revert: wrong payment\n {2}at Till \(Shop\.sol:\d+:\d+\) {2}require\(msg\.value == units \* price/)
		assert.match(why(till, "buy(uint256)", [2_000_000], 6_000_000n), /Short\(address,uint256,uint256\).*\n.*Ledger.*revert Short.*\n.*Till.*ledger\.transfer\(msg\.sender/)
		assert.match(why(till, "refund(uint256)", [1]), /panic 0x11.*\n.*allowance\[from\]\[msg\.sender\] -= amount.*\n.*ledger\.transferFrom/)
		assert.match(net.explain(net.send({ from: B, to: lab, data: bytes(encode("forever()")), gas: 100_000n })), /^out of gas\n.*Lab .*while \(true\)/)
	}
})

test("unknown code is reported by address, never as a guessed line", () => {
	const net = new Devnet({ artifacts: optimized })
	const r = net.send({ from: A, data: op("5f5ffd") })
	assert.match(net.explain(r), /^revert\n {2}at 0x[0-9a-f]{40} pc 2$/)
})

test("snapshots restore everything and do not leak memory", () => {
	const { net, at, send, read } = shop()
	const till = at("Till").created
	const id = net.snapshot(), blocks = net.blocks.length
	send(till, "buy(uint256)", [5], 15n)
	const inner = net.snapshot()
	at("Lab")
	assert.equal(net.revert(id), true)
	assert.equal(net.revert(inner), false) // reverting an outer snapshot invalidates inner ones
	assert.equal(read(till, "sold()"), 0n)
	assert.equal(net.blocks.length, blocks)
	const round = (i) => { const s = net.snapshot(); at("Lab"); send(till, "buy(uint256)", [i + 1], 3n * BigInt(i + 1)); net.revert(s) }
	for (let i = 0; i < 100; i++) round(i)
	const heap = net.evm.heapBytes()
	for (let i = 0; i < 2000; i++) round(i)
	assert.equal(net.evm.heapBytes(), heap)
})

test("eth_call leaves no trace", () => {
	const { net, at, read } = shop()
	const till = at("Till").created
	const r = net.call({ from: B, to: till, value: 15n, data: bytes(encode("buy(uint256)", [5])) })
	assert.equal(r.success, true)
	assert.equal(r.logs.length, 1)
	assert.equal(read(till, "sold()"), 0n)
	assert.equal(net.evm.account(B).nonce, 0n)
})

test("engine limits raise an error and roll back instead of inventing a result", () => {
	const net = new Devnet({ gasLimit: 10n ** 13n })
	const before = net.evm.account(A)
	// MSTORE8 far beyond the 256 MiB region, with enough gas to pay for it.
	assert.throws(() => net.send({ from: A, data: op("5f 63 1fffffff 53 00"), gas: 10n ** 12n }), EngineLimitError)
	assert.deepEqual(net.evm.account(A), before)
	assert.equal(net.send({ from: A, data: op("00") }).success, true)
})

test("runaway recursion and return data are bounded by gas, not by the host stack", () => {
	const { net, at } = shop()
	const lab = at("Lab").created
	// CALL self with all gas until depth or gas runs out.
	const code = "5f5f5f5f5f305af100"
	net.evm.setCode("0x00000000000000000000000000000000000c0de0", op(code))
	const deep = new Devnet({ gasLimit: 10n ** 12n })
	deep.evm.setCode("0x00000000000000000000000000000000000c0de0", op(code))
	for (const n of [net, deep]) assert.equal(n.send({ from: A, to: "0x00000000000000000000000000000000000c0de0" }).success, true)
	assert.equal(net.call({ to: lab, data: bytes(encode("dive(uint256)", [200])) }).success, true)
})

test("transient storage lasts one transaction; storage lasts", () => {
	const net = new Devnet()
	// tstore(0,1) sstore(0, tload(0)+sload(0)) on calls with data; return tload(0) otherwise
	net.evm.setCode("0x00000000000000000000000000000000000c0de1", op("36 600c 57 5f5c5f5260205ff3 5b 60015f5d 5f5c5f54015f55 00"))
	const to = "0x00000000000000000000000000000000000c0de1"
	for (let i = 0; i < 2; i++) assert.equal(net.send({ from: A, to, data: op("01") }).success, true)
	assert.equal(net.evm.storage(to, 0), 2n)
	assert.equal(BigInt(hex(net.call({ to }).output)), 0n)
})

test("precompiles from the established library answer known vectors", () => {
	const evm = new Evm()
	const zero = `0x${"00".repeat(20)}`
	evm.setBlock({ number: 1n, timestamp: 1n, baseFee: 0n, gasLimit: 30_000_000n, chainId: 1n, coinbase: zero })
	const call = (id, data) => evm.transact({ from: zero, to: `0x${id.toString(16).padStart(40, "0")}`, data: op(data), call: true })
	assert.equal(hex(call(2, "").output), "0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
	assert.equal(hex(call(3, "").output).slice(26), "9c1185a5c5e9fc54612808977ee8f548b2258d31")
	assert.equal(hex(call(4, "0102").output), "0x0102")
	assert.equal(hex(call(5, [1, 1, 1].map((n) => hex(word(n)).slice(2)).join("") + "030205").output), "0x04") // 3^2 mod 5
	assert.equal(call(6, "01".repeat(64)).success, false) // not a curve point
})

test("Cancun has no calldata floor", () => {
	const data = Buffer.alloc(1000, 1)
	const gas = (hardfork) => new Devnet({ hardfork }).send({ from: A, to: B, data }).gasUsed
	assert.equal(gas("prague"), 21_000n + 40n * 1000n)
	assert.equal(gas("cancun"), 21_000n + 16n * 1000n)
	assert.throws(() => new Devnet({ hardfork: "london" }), /unsupported hardfork/)
})

test("JSON-RPC refuses what it cannot do", () => {
	const { net, at } = shop()
	at("Till")
	const code = (method, ...p) => { try { net.rpc(method, p) } catch (e) { return e.code } }
	assert.equal(code("eth_getBalance", A, "0x0"), -32004) // historical state
	assert.equal(code("eth_sendTransaction", { from: A, to: B, authorizationList: [{}] }), -32004)
	assert.equal(code("eth_sendTransaction", { from: `0x${"12".repeat(20)}`, to: B }), -32000)
	assert.equal(code("eth_sendTransaction", { from: A, to: B, gas: "0x5207" }), -32000)
	assert.equal(code("debug_traceTransaction", "0x"), -32601)
	assert.equal(net.rpc("eth_getLogs", [{ fromBlock: "0x0", topics: [encode("x()")] }]).length, 0)
	assert.equal(net.rpc("eth_getLogs", [{ fromBlock: "0x0" }]).length, 1)
	// The estimate is the least gas that works, including what 63/64 forwarding withholds.
	const buy = { from: A, to: net.txs.values().next().value.result.created, value: 9n, data: bytes(encode("buy(uint256)", [3])) }
	const { gas } = net.estimate(buy)
	assert.equal(net.call({ ...buy, gas }).success, true)
	assert.equal(net.call({ ...buy, gas: gas - 1n }).success, false)
})

test("every fault in the corpus maps to its marked line", () => {
	const wrong = []
	for (const optimize of [true, false]) {
		const net = new Devnet({ artifacts: compile(fileURLToPath(new URL("./fixtures/Faults.sol", import.meta.url)), { optimize }) })
		const to = net.send({ from: A, data: net.artifacts.find((a) => a.name === "Faults").init }).created
		for (let n = 0; n < 16; n++) {
			const r = net.call({ from: A, to, data: bytes(encode(`f${n}(uint256)`, [1])) })
			assert.equal(r.success, false, `f${n}`)
			const lines = net.explain(r).split("\n")
			if (!new RegExp(`// fault ${n}$`).test(lines[1])) wrong.push(`${optimize ? "optimized" : "plain"} f${n}: ${lines.slice(0, 2).join(" ")}`)
			if (n === 13) assert.match(lines[2], /via 13/)
		}
	}
	assert.deepEqual(wrong, [])
})
