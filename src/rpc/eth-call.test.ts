import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { handleRequest } from "./handler.js"

const call = (id: string | number, data: string) => ({ jsonrpc: "2.0", id, method: "eth_call", params: [{ data }] })
const word = `0x${"00".repeat(31)}2a`
// Store 42 in memory, then RETURN or REVERT with the same word.
const prefix = "0x602a60005260206000"
const revert = (id: string | number, data: string) => ({
	jsonrpc: "2.0",
	id,
	error: { code: 3, message: "execution reverted", data },
})

describe("eth_call result and revert data", () => {
	it.effect("preserves revert bytes without reporting a success", () =>
		Effect.gen(function* () {
			const send = handleRequest(yield* TevmNodeService)
			const raw = yield* send(JSON.stringify(call("failed", `${prefix}fd`)))
			expect(JSON.parse(raw)).toEqual(revert("failed", word))
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reports an empty revert payload with a numeric id", () =>
		Effect.gen(function* () {
			const send = handleRequest(yield* TevmNodeService)
			const raw = yield* send(JSON.stringify(call(0, "0x60006000fd")))
			expect(JSON.parse(raw)).toEqual(revert(0, "0x"))
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("keeps a reverted call separate from successful and unsupported calls in a batch", () =>
		Effect.gen(function* () {
			const send = handleRequest(yield* TevmNodeService)
			const raw = yield* send(
				JSON.stringify([
					call(1, `${prefix}fd`),
					call(2, `${prefix}f3`),
					{ jsonrpc: "2.0", id: 3, method: "unknown", params: [] },
				]),
			)
			const results = JSON.parse(raw)
			expect(results).toContainEqual(revert(1, word))
			expect(results).toContainEqual({ jsonrpc: "2.0", id: 2, result: word })
			expect(results).toContainEqual({
				jsonrpc: "2.0",
				id: 3,
				error: { code: -32601, message: "Method not found: unknown" },
			})
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("keeps execution faults distinct from explicit reverts", () =>
		Effect.gen(function* () {
			const send = handleRequest(yield* TevmNodeService)
			const raw = yield* send(JSON.stringify(call(4, "0xfd")))
			const result = JSON.parse(raw)
			expect(result.error.code).toBe(-32603)
			expect(result.error).not.toHaveProperty("data")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("returns a deployed contract revert without committing its storage write", () =>
		Effect.gen(function* () {
			const send = handleRequest(yield* TevmNodeService)
			const request = (method: string, params: unknown[]) =>
				send(JSON.stringify({ jsonrpc: "2.0", id: 5, method, params })).pipe(Effect.map((raw) => JSON.parse(raw)))
			const [from] = (yield* request("eth_accounts", [])).result as string[]
			// Deploy 15 bytes that write 42 to slot zero, then revert with the same value.
			const input = "0x600f600c600039600f6000f3602a600055602a60005260206000fd"
			const tx = yield* request("eth_sendTransaction", [{ from, input }])
			const receipt = yield* request("eth_getTransactionReceipt", [tx.result])
			const to = receipt.result.contractAddress
			expect(to).toMatch(/^0x[0-9a-f]{40}$/)
			expect(yield* request("eth_call", [{ to }, "latest"])).toEqual(revert(5, word))
			const zero = `0x${"00".repeat(32)}`
			expect((yield* request("eth_getStorageAt", [to, zero, "latest"])).result).toBe(zero)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
