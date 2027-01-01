// Certified bounds against an independent Prague EVM (@ethereumjs/evm).
import assert from "node:assert/strict"
import { Common, Hardfork, Mainnet } from "@ethereumjs/common"
import { createEVM } from "@ethereumjs/evm"
import { SimpleStateManager } from "@ethereumjs/statemanager"
import { Account, Address, bytesToHex, hexToBytes } from "@ethereumjs/util"
import { compile, lean, prng } from "./lib.mjs"

const seed = Number(process.env.SEED ?? 4249)
const rounds = Number(process.env.ROUNDS ?? 1500)
const random = prng(seed)
const common = new Common({ chain: Mainnet, hardfork: Hardfork.Prague })
const contract = new Address(hexToBytes(`0x${"c0".repeat(20)}`))
const people = [0, 0x11, 0x22, 0x33].map((b) => new Address(new Uint8Array(20).fill(b)))
const hex = (b) => (b.length ? bytesToHex(b).slice(2) : "-")
const word = (n) => BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, "0")
const list = (m) => (m.size ? [...m].map(([k, v]) => `${k}=${v}`).join(",") : "-")

async function deploy(code) {
	const stateManager = new SimpleStateManager({ common })
	const evm = await createEVM({ common, stateManager })
	await stateManager.putAccount(contract, new Account())
	await stateManager.putCode(contract, hexToBytes(`0x${code}`))
	return { evm, stateManager }
}

/** Run one real call, optionally recording each instruction for replay in the Lean model. */
async function call({ evm, stateManager }, data, { gas, value = 0n, caller = people[1], record = false }) {
	const seen = []
	const listener = (e, done) => {
		seen.push({ pc: e.pc, op: e.opcode.code, gas: e.gasLeft, stack: e.stack.slice().reverse(), memory: e.memory.slice() })
		done?.()
	}
	if (record) evm.events.on("step", listener)
	const funded = (await stateManager.getAccount(caller)) ?? new Account()
	funded.balance = 1n << 100n
	await stateManager.putAccount(caller, funded)
	const { execResult } = await evm.runCall({ to: contract, caller, origin: caller, data: hexToBytes(`0x${data}`), gasLimit: gas, value })
	if (record) evm.events.off("step", listener)
	return { used: execResult.executionGasUsed, error: execResult.exceptionError?.error, output: execResult.returnValue, seen }
}

/** The observed environment (never the control flow or arithmetic) as model input. */
function replayLine(code, data, gas, { seen, used, error }) {
	const reads = new Map(), hashes = new Map(), costs = new Map(), storage = new Map(), written = new Set()
	for (const [i, s] of seen.entries()) {
		const after = seen[i + 1]
		if (!after) {
			// A final storage access at the end of the code has no next step to read its price from.
			if ((s.op === 0x54 || s.op === 0x55) && error === undefined) costs.set(i.toString(16), (s.gas - (gas - used)).toString(16))
			break
		}
		const top = () => after.stack[0].toString(16)
		if (s.op === 0x20) {
			const [o, n] = s.stack.map(Number)
			const image = new Uint8Array(n)
			image.set(s.memory.subarray(o, o + n))
			hashes.set(bytesToHex(image).slice(2), top())
		} else if (s.op === 0x54 || s.op === 0x55) {
			costs.set(i.toString(16), (s.gas - after.gas).toString(16))
			const key = s.stack[0].toString(16)
			if (s.op === 0x54 && !written.has(key)) storage.set(key, top())
			written.add(key)
		} else if ((s.op >= 0x30 && s.op <= 0x48 && s.op !== 0x35) ) reads.set(s.op.toString(16), top())
	}
	return [code, gas, data === "" ? "-" : data, list(reads), list(hashes), list(costs), list(storage)].join(" ")
}

let steps = 0
function sameExecution(code, data, gas, real, label) {
	const model = lean("trace", [replayLine(code, data, gas, real)])
	const last = model.pop()
	const expected = real.seen.map((s) => `step ${s.pc} ${s.gas} ${s.stack.map((w) => w.toString(16)).join(" ")}`)
	assert.deepEqual(model.slice(0, expected.length), expected, `${label}: step mismatch`)
	// An EVM that runs off the end of the code reports no further step; neither does the model.
	assert(model.length <= expected.length + 1, `${label}: extra steps`)
	const outcome = last.split(" ")
	if (real.error === undefined) assert.equal(outcome[3] ?? "", hex(real.output).replace("-", ""), label)
	else assert.equal(outcome[2], real.error === "revert" ? "revert" : "fault", `${label}: ${real.error}`)
	if (real.error === undefined || real.error === "revert") assert.equal(BigInt(outcome[1]), gas - real.used, label)
	steps += expected.length
}

// 1. A Solidity contract: every function, random callers, values and accumulated state.
const report = {}
const ledger = compile("Ledger")
const names = Object.keys(ledger.methods)
const parse = (line) => {
	const [status, gas, reverts] = line.split(" ")
	return status === "ok" ? { gas: BigInt(gas), mayRevert: reverts === "may-revert" } : undefined
}
const lines = lean("bound", [`${ledger.code} -`, ...names.map((n) => `${ledger.code} ${ledger.methods[n]}`)]).map(parse)
assert(lines.every(Boolean), "every Ledger function is bounded")
const whole = lines.shift()
const bounds = Object.fromEntries(names.map((n, i) => [n, lines[i]]))
const chain = await deploy(ledger.code)
// Slot 0 is `owner`.
await chain.stateManager.putStorage(contract, new Uint8Array(32), people[1].bytes)
const observed = Object.fromEntries(names.map((n) => [n, 0n]))
let calls = 0, reverts = 0
for (let i = 0; i < rounds; i++) {
	const name = names[random(names.length)]
	const args = name.slice(name.indexOf("(") + 1, -1).split(",").filter(Boolean)
	let data = ledger.methods[name] + args.map((t) => t === "address"
		? word(`0x${random(3) ? hex(people[random(4)].bytes) : random(200).toString(16).padStart(40, "7")}`)
		: word(random(8) ? BigInt(random(1000)) : [0n, 1n, (1n << 256n) - 1n][random(3)])).join("")
	if (random(20) === 0) data = data.slice(0, 8 + 2 * random((data.length - 8) / 2 + 1))
	const gas = bounds[name].gas + 2300n
	const record = i % 5 === 0
	const real = await call(chain, data, { gas, record, value: random(25) === 0 ? 1n : 0n, caller: people[1 + random(3)] })
	assert(real.error === undefined || real.error === "revert", `seed=${seed} round=${i} ${name}: ${real.error}`)
	assert(real.used <= bounds[name].gas && real.used <= whole.gas, `seed=${seed} round=${i} ${name}: ${real.used}`)
	if (real.used > observed[name]) observed[name] = real.used
	if (record) sameExecution(ledger.code, data, gas, real, `round ${i} ${name}`)
	calls++
	if (real.error) reverts++
}
report.ledger = {
	calls, reverts,
	functions: Object.fromEntries(names.map((n) => [n, { bound: Number(bounds[n].gas), observedMax: Number(observed[n]) }])),
}

// 2. A path sampling does not find. The bound covers it without being told where it is.
const rare = compile("Rare")
const [settle, sum] = lean("bound", [`${rare.code} ${rare.methods["settle(uint256)"]}`, `${rare.code} ${rare.methods["sum(uint256)"]}`])
assert.match(sum, /^none /, "an input-dependent loop has no bound")
let sampled = 0n
for (let i = 0; i < rounds; i++) {
	const key = Array.from({ length: 64 }, () => random(16).toString(16)).join("")
	const real = await call(await deploy(rare.code), rare.methods["settle(uint256)"] + key, { gas: 1_000_000n })
	if (real.used > sampled) sampled = real.used
}
const trigger = (BigInt(contract.toString()) << 8n) ^ 0x9d3f27c1n
const worst = await call(await deploy(rare.code), rare.methods["settle(uint256)"] + word(trigger), { gas: 1_000_000n })
assert(worst.error === undefined && worst.used > sampled && worst.used <= parse(settle).gas)
const starved = await call(await deploy(rare.code), rare.methods["settle(uint256)"] + word(trigger), { gas: sampled + 2300n })
assert.equal(starved.error, "out of gas", "a sampled limit fails on the rare input")
report.rare = { samples: rounds, sampledMax: Number(sampled), actualWorst: Number(worst.used), bound: Number(parse(settle).gas), loop: sum }

// 3. Generated programs, including invalid ones: a certified program may never fault.
const pick = (xs) => xs[random(xs.length)]
let certified = 0, refused = 0, faulted = 0
const programs = []
for (let i = 0; i < rounds; i++) {
	const out = []
	for (let n = 3 + random(25); n > 0; n--) {
		const kind = random(10)
		if (kind < 4) { const size = pick([1, 1, 1, 2, 32]); out.push(0x5f + size, ...Array.from({ length: size }, () => random(size === 1 ? 128 : 256))) }
		else if (kind < 6) out.push(pick([1, 2, 3, 4, 6, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1b, 0x1c]))
		else if (kind < 7) out.push(pick([0x80, 0x81, 0x82, 0x90, 0x91, 0x50, 0x5b, 0x5f]))
		else if (kind < 8) out.push(pick([0x33, 0x34, 0x35, 0x36, 0x3d, 0x54, 0x55]))
		else if (kind < 9) out.push(0x60, 32 * random(5) + pick([0, 0, 1, 31]), pick([0x51, 0x52, 0x52]))
		else out.push(...pick([[0x60, random(80), 0x57], [0x60, random(80), 0x56], [0x60, random(99), 0x60, random(99), 0x20], [0x60, random(99), 0x60, random(99), 0xa0 + random(3)], [0x60, random(70), 0x60, random(70), pick([0xf3, 0xfd])], [0x00]]))
	}
	// Truncated immediates matter too.
	programs.push(Buffer.from(out.slice(0, out.length - random(2))).toString("hex"))
}
const verdicts = lean("bound", programs.map((p) => `${p} -`)).map(parse)
for (const [i, code] of programs.entries()) {
	const bound = verdicts[i]
	const machine = await deploy(code)
	const data = Array.from({ length: random(70) }, () => (random(3) ? "00" : random(256).toString(16).padStart(2, "0"))).join("")
	const gas = bound ? bound.gas + 2300n : 100_000n
	const real = await call(machine, data, { gas, record: true })
	const label = `seed=${seed} program=${code} data=${data}`
	if (bound) {
		certified++
		assert(real.error === undefined || (bound.mayRevert && real.error === "revert"), `${label}: ${real.error}`)
		assert(real.used <= bound.gas, label)
	} else refused++
	if (real.error && real.error !== "revert") faulted++
	sameExecution(code, data, gas, real, label)
}
assert(certified > rounds / 50 && faulted > rounds / 50, "both kinds of program were exercised")
report.generated = { programs: rounds, certified, refused, faulted }
report.stepsMatched = steps
console.log(JSON.stringify({ seed, ...report }, null, 1))
