import { Effect } from "effect"
import * as fc from "fast-check"
import { expect, it } from "vitest"
import { bigintToBytes32, bytesToBigint } from "./conversions.js"
import { WasmExecutionError } from "./errors.js"
import { frameBalances } from "./host-adapter.js"
import type { HostCallbacks } from "./wasm.js"

const address = (n: number) => Uint8Array.from({ length: 20 }, (_, i) => (i === 19 ? n : 0))
const sender = address(1)
const target = address(2)
const other = address(3)
const host: HostCallbacks = { onBalanceRead: () => Effect.succeed(bigintToBytes32(100n)) }
const frame = { caller: sender, address: target, value: bigintToBytes32(7n) }
const reader = (callbacks: HostCallbacks) => {
	if (!callbacks.onBalanceRead) throw new Error("Missing balance callback")
	return callbacks.onBalanceRead
}
const read = (callbacks: HostCallbacks, key: Uint8Array) => bytesToBigint(Effect.runSync(reader(callbacks)(key)))

it("includes incoming value before contract execution", () => {
	expect(read(frameBalances(host, frame), target.slice())).toBe(107n)
})
it("deducts value and prepaid gas from the sender", () => {
	expect(read(frameBalances(host, frame, 9n), sender.slice())).toBe(84n)
})
it("deducts prepaid gas even on a zero-value call", () => {
	expect(read(frameBalances(host, { caller: sender, address: target }, 9n), sender)).toBe(91n)
})
it("nets self-transfers while retaining the gas payment", () => {
	expect(read(frameBalances(host, { ...frame, address: sender }, 9n), sender)).toBe(91n)
})
it("leaves an unrelated address unchanged", () => {
	expect(read(frameBalances(host, frame, 9n), other)).toBe(100n)
})
it("leaves raw bytecode without a recipient unchanged", () => {
	expect(frameBalances(host, { caller: sender, value: frame.value })).toBe(host)
})
it("uses the zero sender when omitted", () => {
	expect(read(frameBalances(host, { address: target, value: frame.value }), address(0))).toBe(93n)
})
it("keeps a host without a balance reader intact", () => {
	const empty = {}
	expect(frameBalances(empty, frame)).toBe(empty)
})
it("reuses the host when no adjustment is required", () => {
	expect(frameBalances(host, { address: target })).toBe(host)
})
it("keeps storage callbacks and the original balance reader isolated", () => {
	const storage = () => Effect.succeed(bigintToBytes32(2n))
	const adjusted = frameBalances({ ...host, onStorageRead: storage }, frame)
	expect(adjusted.onStorageRead).toBe(storage)
	expect(read(adjusted, target)).toBe(107n)
	expect(read(adjusted, target)).toBe(107n)
	expect(read(host, target)).toBe(100n)
})
it("propagates a host read failure", () => {
	const error = new WasmExecutionError({ message: "No balance" })
	const callbacks = frameBalances({ onBalanceRead: () => Effect.fail(error) }, frame)
	expect(Effect.runSync(Effect.flip(reader(callbacks)(target)))).toBe(error)
})
it("conserves value across distinct and identical accounts after prepaid gas", () => {
	const amount = fc.bigInt({ min: 0n, max: (1n << 120n) - 1n })
	fc.assert(
		fc.property(amount, amount, amount, amount, fc.boolean(), (value, gas, remainder, prior, same) => {
			const initial = remainder + gas + value
			const base = {
				onBalanceRead: (key: Uint8Array) => Effect.succeed(bigintToBytes32(key[19] === 1 ? initial : prior)),
			}
			const adjusted = frameBalances(
				base,
				{ caller: sender, address: same ? sender : target, value: bigintToBytes32(value) },
				gas,
			)
			const left = read(adjusted, sender)
			const right = read(adjusted, target)
			expect(left).toBe(same ? remainder + value : remainder)
			expect(right).toBe(same ? prior : prior + value)
			expect(left + right + gas).toBe(initial + prior)
		}),
		{ numRuns: 512, seed: 750033 },
	)
})
