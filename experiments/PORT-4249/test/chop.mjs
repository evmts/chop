// The same tasks through Chop's shipped code. Run with Bun from the repository root.
import assert from "node:assert/strict"
import { Effect } from "effect"
import { EvmWasmService, EvmWasmTest, collectValidJumpDests } from "../../../src/evm/wasm.ts"
import { compile, lean, prng } from "./lib.mjs"

const execute = (code, data, gas) => Effect.runPromise(Effect.either(Effect.scoped(Effect.gen(function* () {
	const evm = yield* EvmWasmService
	return yield* evm.execute({ bytecode: Buffer.from(code, "hex"), calldata: Buffer.from(data, "hex"), gas })
}).pipe(Effect.provide(EvmWasmTest)))))

// What a developer gets today for an ordinary contract.
const ledger = compile("Ledger")
const today = await execute(ledger.code, `${ledger.methods["total()"]}`, 1_000_000n)
console.log("engine on Ledger.total():", today._tag, today.left?.message ?? "")

// The proved jump analysis against the production scanner.
const seed = Number(process.env.SEED ?? 4249)
const random = prng(seed)
const codes = [ledger.code]
for (let size = 1; size <= 32; size++) for (let tail = 0; tail <= size + 1; tail++) codes.push((0x5f + size).toString(16) + "5b".repeat(tail))
for (let i = 0; i < 4096; i++) {
	codes.push(Array.from({ length: random(300) }, () => [0x5b, 0x60 + random(32), random(256)][random(3)].toString(16).padStart(2, "0")).join("") || "5b")
}
const proved = lean("dests", codes)
let next = 0
for (const code of codes) {
	const expected = [...collectValidJumpDests(Buffer.from(code, "hex"))].join(",")
	// An empty result prints as an empty line, which the reader drops.
	const actual = expected === "" ? "" : proved[next++]
	assert.equal(actual, expected, `seed=${seed} code=${code}`)
}
assert.equal(next, proved.length)
console.log(JSON.stringify({ seed, jumpAnalyses: codes.length }))

// Programs the shipped engine does support: bounds must hold there as well.
const programs = {
	"store a constant": "602a60005500",
	"branch on calldata size": "36600557005b600160005500",
	"add and return": "600560040160005260206000f3",
	"emit a log": "60206000a000",
}
for (const [name, code] of Object.entries(programs)) {
	const [status, gas] = lean("bound", [`${code} -`])[0].split(" ")
	assert.equal(status, "ok", name)
	for (const data of ["", "ff"]) {
		const run = await execute(code, data, BigInt(gas) + 2300n)
		assert.equal(run._tag, "Right", `${name}: ${run.left?.message}`)
		assert(run.right.success && run.right.gasUsed <= BigInt(gas), `${name}: ${run.right.gasUsed} > ${gas}`)
	}
}
console.log(JSON.stringify({ enginePrograms: Object.keys(programs).length }))
