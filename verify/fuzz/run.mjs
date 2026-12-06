// Run with Bun from the repository root after building the Lean oracle.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { calculateIntrinsicGas } from "../../src/evm/intrinsic-gas.ts"
import { collectValidJumpDests } from "../../src/evm/wasm.ts"

const iterations = Number(process.env.FUZZ_ITERATIONS ?? 4096)
const seed = Number(process.env.FUZZ_SEED ?? 0xc4019)
assert(Number.isSafeInteger(iterations) && iterations > 0)
assert(Number.isInteger(seed) && seed > 0 && seed <= 0xffffffff)
let state = seed
function random(limit) {
	state ^= state << 13
	state ^= state >>> 17
	state ^= state << 5
	return (state >>> 0) % limit
}

const prague = {
	hardfork: "prague",
	isEip2028Enabled: true, isEip2930Enabled: true, isEip3860Enabled: true,
	isEip7623Enabled: true, isEip7702Enabled: true,
}
const address = "0x" + "11".repeat(20)
const key = "0x" + "22".repeat(32)
const lengths = [0, 1, 31, 32, 33, 63, 64, 65, 1023, 1024, 1025, 49151, 49152]
function gasCase(index) {
	const length = index < lengths.length ? lengths[index] : random(513)
	const threshold = [0, 256, 128, random(257)][index % 4]
	let zero = 0
	const data = Uint8Array.from({length}, () => {
		if (random(256) < threshold) {
			zero++
			return 0
		}
		return 1 + random(255)
	})
	const isCreate = random(2) === 1
	const authorizationCount = random(4) === 0 ? random(5) : 0
	const accessList = Array.from({length: random(3)}, () => ({
		address, storageKeys: Array(random(5)).fill(key),
	}))
	const keys = accessList.reduce((count, entry) => count + entry.storageKeys.length, 0)
	return {
		row: [zero, length - zero, Number(isCreate), accessList.length, keys, authorizationCount].join(" "),
		actual: calculateIntrinsicGas({data, isCreate, authorizationCount, accessList}, prague),
	}
}

function checkJump(code, label) {
	const expected = []
	let payload = 0
	for (const [offset, byte] of code.entries()) {
		if (payload > 0) payload--
		else if (byte === 91) expected.push(offset)
		else if ((byte >>> 5) === 3) payload = (byte & 31) + 1
	}
	assert.deepEqual([...collectValidJumpDests(code)], expected, label)
}
let jumpVectors = 0
for (let width = 1; width <= 32; width++) {
	for (let remaining = 0; remaining <= width + 1; remaining++) {
		checkJump(Uint8Array.of(0x5b, 0x5f + width, ...Array(remaining).fill(0x5b)), `PUSH${width} tail ${remaining}`)
		jumpVectors++
	}
}
for (let start = 0; start < iterations; start += 256) {
	const cases = []
	for (let i = start; i < Math.min(start + 256, iterations); i++) {
		cases.push(gasCase(i))
		const code = Uint8Array.from({length: random(257)}, () => {
			const choice = random(4)
			if (choice === 0) return 0x5b
			if (choice === 1) return 0x60 + random(32)
			return random(256)
		})
		checkJump(code, `seed=${seed} case=${i} code=${Buffer.from(code).toString("hex")}`)
		jumpVectors++
	}
	const oracle = spawnSync("verify/lean/.lake/build/bin/oracle", [], {
		input: cases.map(c => c.row + "\n").join(""), encoding: "utf8",
	})
	if (oracle.error) throw oracle.error
	assert.equal(oracle.status, 0, oracle.stderr)
	const lines = oracle.stdout.trimEnd().split("\n")
	assert.equal(lines.length, cases.length)
	for (const [offset, entry] of cases.entries()) {
		assert.equal(lines[offset], entry.actual.toString(), `seed=${seed} case=${start + offset} oracle input=${entry.row}`)
	}
}
console.log(JSON.stringify({seed, gasOracleVectors: iterations, jumpVectors, fuzzVectors: iterations + jumpVectors}))
