import { describe, it } from "@effect/vitest"
import { Effect, Ref } from "effect"
import { expect } from "vitest"
import { hexToBytes } from "../evm/conversions.js"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { estimateGasHandler } from "./estimateGas.js"

describe("estimateGasHandler", () => {
	it.effect("returns 21000 for simple transfer", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const gas = yield* estimateGasHandler(node)({
				to: `0x${"00".repeat(19)}ff`,
			})
			expect(gas).toBe(21000n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("charges empty creation when no to and no data", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const gas = yield* estimateGasHandler(node)({})
			expect(gas).toBe(53000n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("includes the Prague calldata floor in a transfer estimate", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const gas = yield* estimateGasHandler(node)({ to: `0x${"22".repeat(20)}`, data: "0x00ff" })
			expect(gas).toBe(21050n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("returns bigint type", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const gas = yield* estimateGasHandler(node)({
				to: `0x${"00".repeat(19)}01`,
			})
			expect(typeof gas).toBe("bigint")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("returns positive value", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const gas = yield* estimateGasHandler(node)({
				to: `0x${"00".repeat(19)}01`,
			})
			expect(gas > 0n).toBe(true)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("finds the smallest limit when a nested call needs more than the gas used", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const set = (at: string, code: string) =>
				node.hostAdapter.setAccount(hexToBytes(at), {
					nonce: 0n,
					balance: 0n,
					codeHash: new Uint8Array(32),
					code: hexToBytes(code),
				})
			const inner = `0x${"b2".repeat(20)}`
			const outer = `0x${"b1".repeat(20)}`
			// Inner: SSTORE(0, 1). Outer: call inner with all gas and revert if it fails.
			yield* set(inner, "0x60015f5500")
			yield* set(outer, `0x5f5f5f5f5f73${"b2".repeat(20)}5af16022575f5ffd5b00`)
			const estimate = yield* estimateGasHandler(node)({ to: outer })

			// The limit in the request covers intrinsic gas too.
			expect(yield* estimateGasHandler(node)({ to: outer, gas: estimate })).toBe(estimate)
			yield* Effect.flip(estimateGasHandler(node)({ to: outer, gas: estimate - 1n }))
			const tiny = yield* Effect.flip(estimateGasHandler(node)({ to: outer, gas: 20_000n }))
			expect(tiny.message).toContain("gas required exceeds allowance")
			// No estimate exceeds what a block accepts.
			yield* Ref.set(node.nodeConfig.blockGasLimit, estimate)
			expect(yield* estimateGasHandler(node)({ to: outer, gas: 2n * estimate })).toBe(estimate)
			yield* Ref.set(node.nodeConfig.blockGasLimit, estimate - 1n)
			yield* Effect.flip(estimateGasHandler(node)({ to: outer, gas: 2n * estimate }))
			yield* Ref.set(node.nodeConfig.blockGasLimit, undefined)

			let runs = 0
			const counted = {
				...node,
				evm: {
					...node.evm,
					executeAsync: (...args: Parameters<typeof node.evm.executeAsync>) => {
						runs++
						return node.evm.executeAsync(...args)
					},
				},
			}
			expect(yield* estimateGasHandler(counted)({ to: outer })).toBe(estimate)
			expect(runs).toBeLessThan(15)

			const at = (gas: bigint) =>
				node.evm.executeAsync({ address: hexToBytes(outer), gas }, node.hostAdapter.hostCallbacks)
			expect((yield* at(estimate - 21_000n)).success).toBe(true)
			expect((yield* at(estimate - 21_001n)).success).toBe(false)
			expect(estimate - 21_000n).toBeGreaterThan((yield* at(1_000_000n)).gasUsed)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
