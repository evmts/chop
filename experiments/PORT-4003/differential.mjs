// Randomized correctness check against Anvil. Each case deploys a generated program, calls it, and compares
// status, gas, logs, returned data and storage. Programs call and create each other.
// Usage: ANVIL=<binary> node differential.mjs [cases=2000] [seed=1] [--mutate]
// --mutate flips one bit in every candidate observation as a negative control: the run must then fail.
import { Devnet, ACCOUNTS } from "./devnet.mjs"
import { bytes, hex, word } from "./evm.mjs"
import { freePort, start } from "./lib.mjs"

const cases = Number(process.argv[2] ?? 2000), seed = Number(process.argv[3] ?? 1), mutate = process.argv.includes("--mutate")
let s = BigInt.asUintN(64, (BigInt(seed) + 0x1234567n) * 0xd1342543de82ef95n) // not a multiple of the step, or seeds would share one stream
const rand = (n) => { // splitmix64
	s = BigInt.asUintN(64, s + 0x9e3779b97f4a7c15n)
	let z = s
	z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n)
	z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn)
	return Number((z ^ (z >> 31n)) % BigInt(n))
}
const pick = (a) => a[rand(a.length)]
const bits = (n) => { let v = 0n; for (let i = 0; i < n; i += 16) v = (v << 16n) | BigInt(rand(65536)); return BigInt.asUintN(n || 1, v) }
const T = 1n << 256n
const value = () => {
	switch (rand(9)) {
		case 0: return BigInt(rand(4))
		case 1: return BigInt(rand(300))
		case 2: return T - 1n - BigInt(rand(3))
		case 3: return (1n << 255n) + BigInt(rand(3)) - 1n
		case 4: return BigInt.asUintN(256, (1n << BigInt(rand(256))) - BigInt(rand(2)))
		case 5: return bits(pick([32, 64, 96, 128, 160, 192, 224]))
		case 7: { let v = 0n; for (let i = 0; i < 8; i++) v = (v << 32n) | pick([0n, 0n, 1n, 0x7fffffffn, 0x80000000n, 0xfffffffen, 0xffffffffn]); return v >> BigInt(32 * rand(7)) } // division corner digits
		case 6: return BigInt.asUintN(256, bits(64) << BigInt(rand(200)))
		default: return bits(256)
	}
}
const push = (v) => { const h = v === 0n ? "" : v.toString(16); const n = (h.length + 1) >> 1; return Buffer.from((0x5f + n).toString(16) + h.padStart(n * 2, "0"), "hex") }
const op = (...o) => Buffer.from(o)
const targets = []
// Fixed callees whose effects depend on call context, called often so that context bugs become visible.
const PROBES = [
	"335f5260 3060205234604052 3d606052 60805ff3", // returns caller, address, value, returndatasize
	"335f55 345f5d 60015455 60015ff3", // writes caller and value to storage and transient slot 0
	"60075f5d 60095f55 5f5ffd", // writes both, then reverts
	"5f35 ff", // self-destructs to the address in calldata
	"303314601757 5f5f5f5f5f305af150 5f5c5f5260205ff3 5b60075f5d5f5ffd", // calls itself, which writes transient slot 0 and reverts; returns that slot
	"5f5c5f52 5f546020526040 5ff3", // returns transient and stored slot 0
].map((h) => Buffer.from(h.replace(/ /g, ""), "hex"))
const probes = []

const program = (depth = 0, size = 6 + rand(40)) => {
	const out = []
	let h = 0, len = 0
	const emit = (...b) => { for (const x of b) { out.push(x); len += x.length } }
	const want = (n) => { while (h < n) { emit(push(value())); h++ } }
	const mem = () => push(BigInt(rand(rand(20) ? 256 : 4000)))
	const n = () => push(BigInt(rand(10) ? rand(100) : rand(3000)))
	for (let i = 0; i < size; i++) {
		const k = rand(100)
		if (k < 38) { // pure words: binary, unary, ternary
			const o = pick([1, 2, 3, 4, 5, 6, 7, 10, 11, 16, 17, 18, 19, 20, 22, 23, 24, 26, 27, 28, 29, 21, 25, 8, 9])
			const a = o === 8 || o === 9 ? 3 : o === 21 || o === 25 ? 1 : 2
			for (let j = 0; j < a; j++) if (rand(3)) { emit(push(o >= 26 && o <= 29 && j === a - 1 ? BigInt(rand(270)) : value())); h++ }
			want(a); emit(op(o)); h -= a - 1
		} else if (k < 46) { want(1); const d = rand(Math.min(h, 16)); emit(op(0x80 + d)); h++ }
		else if (k < 52) { want(2); emit(op(0x90 + rand(Math.min(h - 1, 16)))) }
		else if (k < 58) { want(1); emit(mem(), op(pick([0x52, 0x52, 0x53]))); h-- }
		else if (k < 61) { emit(mem(), op(0x51)); h++ }
		else if (k < 64) { emit(n(), mem(), op(0x20)); h++ }
		else if (k < 67) { want(1); emit(push(BigInt(rand(6))), op(pick([0x55, 0x55, 0x5d]))); h-- }
		else if (k < 70) { emit(push(BigInt(rand(6))), op(pick([0x54, 0x54, 0x5c]))); h++ }
		else if (k < 73) { emit(op(pick([0x30, 0x33, 0x34, 0x36, 0x38, 0x3d, 0x46, 0x47, 0x58, 0x59, 0x5a]))); h++ }
		else if (k < 75) { emit(push(rand(6) ? BigInt(rand(80)) : value()), op(0x35)); h++ }
		else if (k < 78) emit(n(), push(rand(8) ? BigInt(rand(200)) : value()), mem(), op(pick([0x37, 0x39, 0x5e])))
		else if (k < 79) emit(op(0x3d), push(0n), mem(), op(0x3e))
		else if (k < 82) { const t = rand(5); want(t); emit(n(), mem(), op(0xa0 + t)); h -= t }
		else if (k < 84) { // forward branch over a filler
			want(1)
			const skip = push(value())
			emit(op(0x61, (len + 4 + skip.length + 1) >> 8, (len + 4 + skip.length + 1) & 255), op(0x57), skip, op(0x50, 0x5b)); h--
		} else if (k < 87) { emit(push(targets.length && rand(3) ? BigInt(pick(targets)) : BigInt(rand(12) + 1)), op(pick([0x3b, 0x3f]))); h++ }
		else if (k < 88 && targets.length) emit(n(), n(), mem(), push(BigInt(pick(targets))), op(0x3c))
		else if (k < 96) { // calls: earlier contracts, precompiles, empty accounts
			const o = pick([0xf1, 0xf1, 0xf2, 0xf4, 0xfa]), t = rand(3) === 0 && probes.length ? BigInt(pick(probes)) : rand(4) && targets.length ? BigInt(pick(targets)) : rand(5) ? BigInt(pick([1, 2, 3, 4, 5, 6, 7, 8, 9])) : 0xabc000n + BigInt(rand(50))
			emit(n(), mem(), n(), mem())
			if (o <= 0xf2) emit(push(rand(3) ? 0n : BigInt(rand(5))))
			emit(push(t), rand(3) ? push(BigInt(rand(200000))) : op(0x5a), op(o)); h++
			if (rand(2)) emit(op(0x3d, 0x5f, 0x60, 0x80, 0x3e)) // keep the returned data where the final RETURN can expose it
		} else if (k < 99 && depth < 2) { // create a generated child
			const body = program(depth + 1, rand(12)), child = rand(4) ? deployer(rand(3) ? body : Buffer.concat([op(0x30), op(0xff)])) : body, two = rand(2)
			const padded = Buffer.concat([child, Buffer.alloc((32 - (child.length % 32)) % 32)])
			for (let j = 0; j < padded.length; j += 32) emit(push(BigInt(hex(padded.subarray(j, j + 32)))), push(BigInt(j)), op(0x52))
			if (two) emit(push(BigInt(rand(3))))
			emit(push(BigInt(child.length)), push(0n), push(BigInt(rand(2))), op(two ? 0xf5 : 0xf0), op(0x80, 0x5f, 0x5f, 0xa1)); h++ // log the address so the harness can inspect it
			if (rand(2)) emit(op(0x5f, 0x5f, 0x5f, 0x5f, 0x5f, 0x85, 0x5a, 0xf1, 0x50))
		} else if (!rand(6)) emit(pick([op(0xfe), op(0x50), push(BigInt(rand(400))), op(0x0c), Buffer.concat([push(7n), op(0x56)])])), h = Math.max(0, h - 1)
	}
	for (let j = 0; h > 0 && j < 8; j++, h--) emit(push(BigInt(j * 32)), op(0x52))
	if (depth && !rand(4)) emit(push(BigInt(pick(targets.length ? targets : ["0x9999"]))), op(0xff))
	emit(push(BigInt(rand(320))), push(0n), op(rand(6) ? 0xf3 : 0xfd))
	return Buffer.concat(out)
}
const deployer = (code) => { // PUSH2 len DUP1 PUSH1 off PUSH0 CODECOPY PUSH0 RETURN, with value accepted
	const head = op(0x61, code.length >> 8, code.length & 255, 0x80, 0x60, 0x0b, 0x5f, 0x39, 0x5f, 0xf3, 0x00)
	return Buffer.concat([head, code])
}

const port = await freePort()
const anvil = await start(process.env.ANVIL, ["--silent", "--hardfork", "prague", "--no-mining", "--gas-limit", "1000000000", "--port", String(port)], port)
const net = new Devnet()
const from = ACCOUNTS[0], q = (n) => `0x${BigInt(n).toString(16)}`
let nonce = 0, compared = 0, bad = 0
const tally = { success: 0, revert: 0, halt: 0, logs: 0, created: 0, destroyed: 0 }
const receipts = async (hashes) => {
	for (;;) {
		const r = await anvil.rpc.batch(hashes.map((h) => ["eth_getTransactionReceipt", h]))
		if (r.every((x) => x.result)) return r.map((x) => x.result)
		// Mined on request with room for a whole batch: Anvil drops what does not fit, and full blocks raise
		// its base fee above our gas price. Programs never observe block fields.
		await anvil.rpc("anvil_setNextBlockBaseFeePerGas", q(1e9))
		await anvil.rpc("evm_mine")
	}
}
const check = (what, want, got, detail) => {
	compared++
	if (mutate) got = got.slice(0, -1) + (got.at(-1) === "0" ? "1" : "0")
	if (want === got) return
	if (bad++ < 5) console.log(`MISMATCH ${what}\n  anvil     ${want.slice(0, 600)}\n  candidate ${got.slice(0, 600)}\n  ${detail.slice(0, 3000)}`)
}
const outcome = (r) => JSON.stringify([r.status, Number(r.gasUsed), r.logs.map((l) => [l.address.toLowerCase(), l.topics, l.data])])
try {
	// Anvil pays tips to the zero address and this harness does not. Make it non-empty on both sides, or
	// a self-destruct to zero is charged for creating an account on one side only.
	const zero = `0x${"00".repeat(20)}`
	net.evm.setBalance(zero, 1n)
	await anvil.rpc("anvil_setBalance", zero, "0x1")
	for (const p of PROBES) {
		const data = deployer(p)
		probes.push(net.send({ from, data, gas: 3_000_000n }).created)
		await anvil.rpc("eth_sendTransaction", { from, data: hex(data), gas: q(3_000_000), nonce: q(nonce++), gasPrice: q(2e9) })
	}
	for (let done = 0; done < cases; done += 50) {
		const txs = []
		for (let i = 0; i < 50; i++) {
			const code = program(0)
			const { created } = net.send({ from, data: deployer(code), gas: 3_000_000n })
			targets.push(created)
			const t = { to: created, data: Buffer.concat([word(value()), word(value())]).subarray(0, rand(65)), value: rand(3) ? 0n : BigInt(rand(1000)), gas: pick([100_000n, 400_000n, 2_000_000n]) }
			const c = net.send({ from, ...t })
			tally[c.success ? "success" : c.error === "revert" ? "revert" : "halt"]++
			tally.logs += c.logs.length
			// Read-only call on the resulting state exposes the output bytes and engine isolation.
			const children = [...new Set(c.logs.filter((l) => l.data === "0x" && l.topics.length === 1 && /^0x0{24}(?!0{36})[0-9a-f]{40}$/.test(l.topics[0])).map((l) => `0x${l.topics[0].slice(26)}`))]
			txs.push({ code, t, created, children, tx: outcome({ status: c.success ? "0x1" : "0x0", ...c }) })
		}
		const sent = []
		for (const { code, t } of txs) sent.push(["eth_sendTransaction", { from, data: hex(deployer(code)), gas: q(3_000_000), nonce: q(nonce++), gasPrice: q(2e9) }],
			["eth_sendTransaction", { from, to: t.to, data: hex(t.data), value: q(t.value), gas: q(t.gas), nonce: q(nonce++), gasPrice: q(2e9) }])
		const got = await receipts((await anvil.rpc.batch(sent)).map((r) => { if (r.error) throw new Error(JSON.stringify(r.error)); return r.result }))
		const reads = []
		for (const { t } of txs) {
			reads.push(["eth_call", { from, to: t.to, data: hex(t.data), gas: q(t.gas) }, "latest"], ["eth_getBalance", t.to, "latest"], ["eth_getTransactionCount", t.to, "latest"])
			for (let i = 0; i < 6; i++) reads.push(["eth_getStorageAt", t.to, q(i), "latest"])
		}
		const offspring = txs.flatMap((x) => x.children)
		const kids = offspring.length ? await anvil.rpc.batch(offspring.flatMap((a) => [["eth_getCode", a, "latest"], ["eth_getBalance", a, "latest"], ["eth_getTransactionCount", a, "latest"]])) : []
		offspring.forEach((address, i) => {
			const [code, balance, count] = kids.slice(3 * i, 3 * i + 3).map((x) => x.result), a = net.evm.account(address)
			check("created account", `${code} ${BigInt(balance)} ${BigInt(count)}`, `${hex(a.code)} ${a.balance} ${a.nonce}`, address)
			tally.created++
			tally.destroyed += code === "0x" && BigInt(count) === 0n
		})
		const theirs = await anvil.rpc.batch(reads)
		txs.forEach(({ code, t, created, tx }, i) => {
			const detail = `case ${done + i} to ${created} code ${hex(code)} data ${hex(t.data)} value ${t.value} gas ${t.gas}`
			check("transaction", outcome(got[2 * i + 1]), tx, detail)
			const w = theirs.slice(i * 9, i * 9 + 9)
			const c = net.call({ from, to: created, data: t.data, gas: t.gas })
			check("eth_call", w[0].error ? `fail ${w[0].error.data ?? "0x"}` : w[0].result, c.success ? hex(c.output) : `fail ${hex(c.output)}`, detail)
			const a = net.evm.account(created)
			check("account", `${BigInt(w[1].result)} ${BigInt(w[2].result)}`, `${a.balance} ${a.nonce}`, detail)
			check("storage", w.slice(3).map((x) => x.result).join(), [0, 1, 2, 3, 4, 5].map((k) => hex(word(net.evm.storage(created, k)))).join(), detail)
		})
	}
} finally {
	await anvil.stop()
}
console.log(JSON.stringify({ cases, seed, mutate, compared, mismatches: bad, outcomes: tally }))
process.exitCode = bad ? 1 : 0
