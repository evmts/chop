import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

// Runtime: PUSH1 0x2a PUSH1 0 MSTORE PUSH1 0x20 PUSH1 0 RETURN → returns uint256(42)
const RUNTIME = "602a60005260206000f3"
// Init: CODECOPY(0, 12, 10) then RETURN(0, 10) → deploys RUNTIME, which starts at byte 12
const INIT = `0x600a600c600039600a6000f3${RUNTIME}`
// CREATE address of anvil account 0 at nonce 0
const EXPECTED_ADDRESS = "0x5fbdb2315678afecb367f032d93f642f64180aa3"

describe("contract deployment in the in-process devnet", () => {
	it.effect("constructor returns runtime code and eth_call reads from it", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			const [from] = (yield* rpc("eth_accounts", [])) as string[]

			const hash = yield* rpc("eth_sendTransaction", [{ from, data: INIT }])
			const receipt = (yield* rpc("eth_getTransactionReceipt", [hash])) as Record<string, unknown>
			expect(receipt.status).toBe("0x1")
			expect(receipt.to).toBeNull()
			expect(receipt.contractAddress).toBe(EXPECTED_ADDRESS)

			expect(yield* rpc("eth_getCode", [EXPECTED_ADDRESS, "latest"])).toBe(`0x${RUNTIME}`)
			expect(yield* rpc("eth_call", [{ to: EXPECTED_ADDRESS, data: "0x" }, "latest"])).toBe(
				`0x${"2a".padStart(64, "0")}`,
			)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reverting constructor deploys nothing and fails the receipt", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			const [from] = (yield* rpc("eth_accounts", [])) as string[]

			// PUSH1 0 PUSH1 0 REVERT
			const hash = yield* rpc("eth_sendTransaction", [{ from, data: "0x60006000fd" }])
			const receipt = (yield* rpc("eth_getTransactionReceipt", [hash])) as Record<string, unknown>
			expect(receipt.status).toBe("0x0")
			expect(receipt.contractAddress).toBeNull()
			expect(yield* rpc("eth_getCode", [EXPECTED_ADDRESS, "latest"])).toBe("0x")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})

// Counter runtime: slot0 += 1, then REVERT when calldata is non-empty.
//   00 PUSH1 0  SLOAD  PUSH1 1  ADD  PUSH1 0  SSTORE
//   09 CALLDATASIZE  PUSH1 0x0e  JUMPI  STOP
//   0e JUMPDEST  PUSH1 0  PUSH1 0  REVERT
const COUNTER_RUNTIME = "60005460010160005536600e57005b60006000fd"
// Constructor: SSTORE(0, 42), CODECOPY(0, 0x11, 0x14), RETURN(0, 0x14); runtime starts at byte 0x11
const COUNTER_INIT = `0x602a6000556014601160003960146000f3${COUNTER_RUNTIME}`
const SLOT_0 = `0x${"00".repeat(32)}`
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

describe("contract storage in the in-process devnet", () => {
	it.effect("increment persists the counter and a reverted increment keeps the old value", () =>
		Effect.gen(function* () {
			const rpc = methodRouter(yield* TevmNodeService)
			const [from] = (yield* rpc("eth_accounts", [])) as string[]
			const receiptOf = (hash: unknown) =>
				rpc("eth_getTransactionReceipt", [hash]).pipe(Effect.map((r) => r as Record<string, unknown>))
			const count = () => rpc("eth_getStorageAt", [EXPECTED_ADDRESS, SLOT_0, "latest"])

			const deploy = yield* receiptOf(yield* rpc("eth_sendTransaction", [{ from, data: COUNTER_INIT }]))
			expect(deploy.status).toBe("0x1")
			expect(deploy.contractAddress).toBe(EXPECTED_ADDRESS)
			expect(yield* count()).toBe(word(42))

			// eth_call executes the increment but must not persist it
			yield* rpc("eth_call", [{ from, to: EXPECTED_ADDRESS, data: "0x" }, "latest"])
			expect(yield* count()).toBe(word(42))

			const increment = yield* receiptOf(
				yield* rpc("eth_sendTransaction", [{ from, to: EXPECTED_ADDRESS, data: "0x" }]),
			)
			expect(increment.status).toBe("0x1")
			expect(yield* count()).toBe(word(43))

			const reverted = yield* receiptOf(
				yield* rpc("eth_sendTransaction", [{ from, to: EXPECTED_ADDRESS, data: "0x01" }]),
			)
			expect(reverted.status).toBe("0x0")
			expect(yield* count()).toBe(word(43))
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
