import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

// The constructor copies a nine-byte runtime which returns the calldata length.
const runtime = "3660005260206000f3"
const init = `0x6009600c60003960096000f3${runtime}`

describe("transaction input and data aliases", () => {
	it.effect("executes creation input as bytecode for eth_call", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			expect(yield* rpc("eth_call", [{ input: init }])).toBe(`0x${runtime}`)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("traces the same bytecode with either field", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			const trace = yield* rpc("debug_traceCall", [{ input: init }])
			expect(trace).toEqual(yield* rpc("debug_traceCall", [{ data: init }]))
			expect(trace).toMatchObject({ failed: false, returnValue: `0x${runtime}` })
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("rejects conflicting fields before sending a transaction", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			const [from] = (yield* rpc("eth_accounts", [])) as string[]
			const before = yield* rpc("eth_getTransactionCount", [from, "latest"])
			const error = yield* Effect.flip(rpc("eth_sendTransaction", [{ from, data: "0x", input: init }]))
			expect(error.message).toContain("data and input")
			expect(yield* rpc("eth_getTransactionCount", [from, "latest"])).toBe(before)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	for (const method of ["eth_call", "debug_traceCall", "eth_estimateGas"]) {
		it.effect(`${method} accepts equivalent mixed-case bytes`, () =>
			Effect.gen(function* () {
				const rpc = methodRouter(yield* TevmNodeService)
				const input = `0x${init.slice(2).toUpperCase()}`
				expect(yield* rpc(method, [{ input, data: init }])).toEqual(yield* rpc(method, [{ data: init }]))
			}).pipe(Effect.provide(TevmNode.LocalTest())),
		)

		it.effect(`${method} rejects conflicting byte strings`, () =>
			Effect.gen(function* () {
				const rpc = methodRouter(yield* TevmNodeService)
				const result = yield* Effect.either(rpc(method, [{ data: init, input: "0x00" }]))
				expect(result._tag).toBe("Left")
				if (result._tag === "Left") expect(result.left.message).toContain("data and input")
			}).pipe(Effect.provide(TevmNode.LocalTest())),
		)
	}

	it.effect("estimates creation gas from input even when data is null", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			const cost = yield* rpc("eth_estimateGas", [{ data: init }])
			expect(cost).not.toBe("0x5208")
			expect(yield* rpc("eth_estimateGas", [{ data: null, input: init }])).toBe(cost)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("rejects non-string aliases before sending a transaction", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			const [from] = (yield* rpc("eth_accounts", [])) as string[]
			for (const fields of [
				{ data: 0, input: init },
				{ data: init, input: false },
			]) {
				const error = yield* Effect.flip(rpc("eth_sendTransaction", [{ from, ...fields }]))
				expect(error.message).toContain("must be hex strings")
			}
			expect(yield* rpc("eth_getTransactionCount", [from, "latest"])).toBe("0x0")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("deploys identical mixed-case aliases exactly once", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			const [from] = (yield* rpc("eth_accounts", [])) as string[]
			const input = `0x${init.slice(2).toUpperCase()}`
			const hash = yield* rpc("eth_sendTransaction", [{ from, input, data: init }])
			expect(yield* rpc("eth_getTransactionReceipt", [hash])).toMatchObject({ status: "0x1" })
			expect(yield* rpc("eth_getTransactionCount", [from, "latest"])).toBe("0x1")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
