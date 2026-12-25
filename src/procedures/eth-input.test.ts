import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

// Runtime: CALLDATASIZE PUSH1 0 MSTORE PUSH1 0x20 PUSH1 0 RETURN → returns the calldata length
const RUNTIME = "3660005260206000f3"
// Init: CODECOPY(0, 12, 9) then RETURN(0, 9) → deploys RUNTIME, which starts at byte 12
const INIT = `0x6009600c60003960096000f3${RUNTIME}`
// CREATE address of anvil account 0 at nonce 0
const CONTRACT = "0x5fbdb2315678afecb367f032d93f642f64180aa3"
const CALLDATA = "0xabcdef"
const CALLDATA_LENGTH = `0x${"3".padStart(64, "0")}`

/** Deploy the calldata-length contract from account 0, sending the init code in `field`. */
const deployWith = (field: "data" | "input") =>
	Effect.gen(function* () {
		const rpc = methodRouter(yield* TevmNodeService)
		const [from] = (yield* rpc("eth_accounts", [])) as string[]
		const hash = yield* rpc("eth_sendTransaction", [{ from, [field]: INIT }])
		return { rpc, from, hash }
	})

describe("calldata sent as `input`", () => {
	it.effect("eth_sendTransaction deploys the contract and records its init code", () =>
		Effect.gen(function* () {
			const { rpc, hash } = yield* deployWith("input")

			const receipt = (yield* rpc("eth_getTransactionReceipt", [hash])) as Record<string, unknown>
			expect(receipt.status).toBe("0x1")
			expect(receipt.contractAddress).toBe(CONTRACT)
			expect(yield* rpc("eth_getCode", [CONTRACT, "latest"])).toBe(`0x${RUNTIME}`)

			const tx = (yield* rpc("eth_getTransactionByHash", [hash])) as Record<string, unknown>
			expect(tx.input).toBe(INIT)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("eth_call passes it to the contract", () =>
		Effect.gen(function* () {
			const { rpc } = yield* deployWith("data")
			expect(yield* rpc("eth_call", [{ to: CONTRACT, input: CALLDATA }, "latest"])).toBe(CALLDATA_LENGTH)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("eth_estimateGas charges for it", () =>
		Effect.gen(function* () {
			const { rpc } = yield* deployWith("data")
			const withInput = yield* rpc("eth_estimateGas", [{ to: CONTRACT, input: CALLDATA }])
			expect(withInput).toBe(yield* rpc("eth_estimateGas", [{ to: CONTRACT, data: CALLDATA }]))
			expect(withInput).not.toBe(yield* rpc("eth_estimateGas", [{ to: CONTRACT }]))
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("debug_traceCall passes it to the contract", () =>
		Effect.gen(function* () {
			const { rpc } = yield* deployWith("data")
			const trace = (yield* rpc("debug_traceCall", [{ to: CONTRACT, input: CALLDATA }])) as Record<string, unknown>
			expect(trace.returnValue).toBe(CALLDATA_LENGTH)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})

describe("calldata sent as both `input` and `data`", () => {
	it.effect("accepts the same bytes in either letter case, and ignores a null field", () =>
		Effect.gen(function* () {
			const { rpc } = yield* deployWith("data")
			for (const fields of [
				{ input: CALLDATA, data: "0xABCDEF" },
				{ input: CALLDATA, data: null },
				{ input: null, data: CALLDATA },
			]) {
				expect(yield* rpc("eth_call", [{ to: CONTRACT, ...fields }, "latest"])).toBe(CALLDATA_LENGTH)
			}
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("rejects different bytes without sending a transaction", () =>
		Effect.gen(function* () {
			const { rpc, from } = yield* deployWith("data")
			for (const method of ["eth_sendTransaction", "eth_call", "eth_estimateGas", "debug_traceCall"]) {
				const outcome = yield* rpc(method, [{ from, to: CONTRACT, input: CALLDATA, data: "0x01" }]).pipe(
					Effect.match({ onFailure: String, onSuccess: () => "accepted" }),
				)
				expect(outcome, method).toContain("`input` and `data` are both set but differ")
			}
			expect(yield* rpc("eth_getTransactionCount", [from, "latest"])).toBe("0x1")
			expect(yield* rpc("eth_blockNumber", [])).toBe("0x1")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
