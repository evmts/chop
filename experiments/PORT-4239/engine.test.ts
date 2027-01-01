import { describe, expect, test } from "bun:test"
import { bytesToHex, hexToBytes } from "viem"
import { random } from "./certify.js"
import { CALLER, HELPER, SELF, direct, word } from "./direct.js"
import { Unsupported } from "./engine.js"
import { Reference } from "./reference.js"

const h = (n: number) => n.toString(16).padStart(2, "0")
const push = (n: bigint) => `7f${word(n)}`

/** Stack operands consumed, for every instruction the generator may emit. */
const arity: Record<number, number> = {}
const define = (n: number, ...ops: number[]) => {
	for (const op of ops) arity[op] = n
}
define(0, 0x30, 0x32, 0x33, 0x34, 0x36, 0x38, 0x3a, 0x3d, 0x46, 0x47, 0x58, 0x59, 0x5a, 0x5b, 0x5f)
define(1, 0x15, 0x19, 0x31, 0x35, 0x3b, 0x3f, 0x50, 0x51, 0x54, 0x5c)
define(
	2,
	...[1, 2, 3, 4, 5, 6, 7, 0x0a, 0x0b],
	...[0x10, 0x11, 0x12, 0x13, 0x14, 0x16, 0x17, 0x18, 0x1a, 0x1b, 0x1c, 0x1d],
	0x20,
	0x52,
	0x53,
	0x55,
	0x5d,
)
define(3, 0x08, 0x09, 0x37, 0x39, 0x3e, 0x5e)
define(2, 0xa0)
define(3, 0xa1)
define(4, 0xa2, 0x3c)
const emitted = Object.keys(arity).map(Number)

const program = (seed: number): string => {
	const r = random(seed)
	const M = 2n ** 256n
	const edges = [
		0n,
		1n,
		2n,
		31n,
		32n,
		33n,
		255n,
		256n,
		M - 1n,
		M - 2n,
		M / 2n,
		M / 2n - 1n,
		BigInt(SELF),
		BigInt(HELPER),
		BigInt(CALLER),
	]
	const small = () => BigInt(r.below(200))
	const operand = () =>
		r.next() < 0.5
			? small()
			: r.next() < 0.7
				? (edges[r.below(edges.length)] as bigint)
				: (M * BigInt(r.below(2 ** 30))) / 2n ** 30n + small()
	let code = ""
	for (let i = 0; i < 40; i++) {
		if (r.next() < 0.12) {
			// Call the helper, SHA-256, identity or an empty account, with varied gas and memory windows.
			const target = [BigInt(HELPER), BigInt(HELPER), 2n, 4n, 0x9999n][r.below(5)] as bigint
			const kind = [0xf1, 0xf4, 0xfa][r.below(3)] as number
			code += push(small()) + push(small()) + push(small()) + push(small())
			if (kind === 0xf1) code += "5f"
			code += push(target) + push(r.next() < 0.5 ? M - 1n : BigInt(r.below(30_000))) + h(kind)
			continue
		}
		const op = emitted[r.below(emitted.length)] as number
		// Offsets stay small most of the time; otherwise nearly every program would end in out-of-gas.
		const memory = op === 0x20 || (op >= 0x37 && op <= 0x3e) || (op >= 0x51 && op <= 0x53) || op === 0x5e || op >= 0xa0
		for (let n = 0; n < (arity[op] as number); n++) code += push(memory && r.next() < 0.99 ? small() : operand())
		code += h(op)
		if (r.next() < 0.1) code += `80${h(0x90)}`
	}
	return `${code}5f5260205ff3`
}
// Writes, logs, returns its calldata size, and reverts when the first calldata byte is odd.
const helper = hexToBytes("0x365f55335f5260205fa05f355f1a600116601c57365f5260205ff35b60205ffd")

describe("engine against the reference EVM", () => {
	test("1,500 random programs agree on status, output, exact gas, events and storage", async () => {
		let succeeded = 0
		for (let seed = 1; seed <= 1500; seed++) {
			const hex = `0x${program(seed)}` as const
			const codes = new Map([
				[SELF, hexToBytes(hex)],
				[HELPER, helper],
			])
			const reference = await Reference.create([CALLER])
			for (const [address, code] of codes) await reference.install(address, code)
			const data = hexToBytes(`0x${word(BigInt(seed) * 2n ** 200n)}aabb`)
			const gas = seed % 3 === 0 ? 30_000 : 1_000_000
			const want = await reference.apply({ from: CALLER, to: SELF, data: bytesToHex(data), gas: BigInt(gas) }, true)
			const got = direct(codes, SELF, data, gas)
			if (want.success) succeeded++
			expect({ seed, ok: got.success, output: bytesToHex(got.output), gas: got.gasUsed }).toEqual({
				seed,
				ok: want.success,
				output: want.output,
				gas: Number(want.gas),
			})
			expect(
				got.logs.map((l) => [`0x${l.address.toString(16)}`, l.topics.map((t) => `0x${word(t)}`), bytesToHex(l.data)]),
			).toEqual(want.logs.map((l) => [l.address, [...l.topics], l.data]))
			for (const { address, slot, value } of got.writes)
				expect(await reference.storage(`0x${address.toString(16)}`, `0x${word(slot)}`)).toBe(value)
		}
		// Guard against a vacuous run in which every program fails the same way.
		expect(succeeded).toBeGreaterThan(300)
		expect(succeeded).toBeLessThan(1450)
	}, 120_000)

	test("work the chop host cannot persist is refused, not reported as a revert", () => {
		const run = (code: string) => () =>
			direct(new Map([[SELF, hexToBytes(`0x${code}`)]]), SELF, new Uint8Array(0), 100_000)
		expect(run("5f5f5f5f600160996001f1")).toThrow(Unsupported)
		expect(run("5f5f5ff0")).toThrow(Unsupported)
		expect(run("5f5f5f5f60015af45f5f5f5f5f60015af1")).toThrow(Unsupported) // ecrecover precompile
	})
})
