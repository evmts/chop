/** Contracts must read the same block values that clients later read over JSON-RPC. */

import { describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { afterEach, expect, vi } from "vitest"
import { HttpTransportService } from "../node/fork/http-transport.js"
import { TevmNode, TevmNodeService, type TevmNodeShape } from "../node/index.js"
import { methodRouter } from "../procedures/router.js"

type Json = Record<string, string>

const rpc = <A = string>(node: TevmNodeShape, method: string, params: readonly unknown[] = []) =>
	methodRouter(node)(method, params).pipe(Effect.map((result) => result as A))

const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`

const RETURN_TOP = "5f5260205ff3" // MSTORE top at 0, RETURN 32 bytes

/** Runtime that stores each opcode's result in slots 0, 1, 2... and returns nothing. */
const record = (...ops: string[]) =>
	`${ops.map((op, slot) => `${op}60${slot.toString(16).padStart(2, "0")}55`).join("")}00`
/** Runtime that returns one opcode's result. */
const read = (op: string) => `${op}${RETURN_TOP}`
const initcode = (runtime: string) =>
	`0x3d60${(runtime.length / 2).toString(16).padStart(2, "0")}80600a3d3981f3${runtime}`

const send = (node: TevmNodeShape, tx: Json) =>
	rpc(node, "eth_sendTransaction", [{ from: node.accounts[0]?.address, ...tx }])

const deploy = (node: TevmNodeShape, data: string) =>
	Effect.gen(function* () {
		const receipt = yield* rpc<Json>(node, "eth_getTransactionReceipt", [yield* send(node, { data })])
		expect(receipt.status).toBe("0x1")
		return String(receipt.contractAddress)
	})

const slots = (node: TevmNodeShape, address: string, count: number) =>
	Effect.all(Array.from({ length: count }, (_, i) => rpc(node, "eth_getStorageAt", [address, word(BigInt(i))]))).pipe(
		Effect.map((values) => values.map(BigInt)),
	)

const CONTEXT = ["42", "43", "45", "48", "41", "46", "3a"] // TIMESTAMP NUMBER GASLIMIT BASEFEE COINBASE CHAINID GASPRICE
const COINBASE = `0x${"c0".repeat(20)}`

/** The recorded slots that the transaction's own block and receipt imply. */
const expected = (node: TevmNodeShape, hash: string) =>
	Effect.gen(function* () {
		const receipt = yield* rpc<Json>(node, "eth_getTransactionReceipt", [hash])
		const block = yield* rpc<Json>(node, "eth_getBlockByHash", [receipt.blockHash, false])
		expect(receipt.status).toBe("0x1")
		const fields = [block.timestamp, block.number, block.gasLimit, block.baseFeePerGas, block.miner]
		return [...fields, yield* rpc(node, "eth_chainId"), receipt.effectiveGasPrice].map((value) => BigInt(String(value)))
	})

afterEach(() => {
	vi.restoreAllMocks()
})

describe("block values seen by a mined transaction", () => {
	it.effect("match its block even when the clock ticks during execution", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const to = yield* deploy(node, initcode(record(...CONTEXT)))
			let now = Date.now() + 1_000_000
			vi.spyOn(Date, "now").mockImplementation(() => {
				now += 1000
				return now
			})
			yield* rpc(node, "anvil_setCoinbase", [COINBASE])
			const hash = yield* send(node, { to, maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x5" })
			const values = yield* slots(node, to, CONTEXT.length)
			expect(values).toEqual(yield* expected(node, hash))
			expect(values[4]).toBe(BigInt(COINBASE))
			expect(values[6]).toBe(1_000_000_005n)
		}).pipe(Effect.provide(TevmNode.LocalTest({ chainId: 4242n }))),
	)

	it.effect("follow next-block overrides, the timestamp interval and chain ID changes", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const to = yield* deploy(node, initcode(record(...CONTEXT)))
			const head = yield* rpc<Json>(node, "eth_getBlockByNumber", ["latest", false])
			const target = BigInt(String(head.timestamp)) + 100_000n
			yield* rpc(node, "evm_setNextBlockTimestamp", [`0x${target.toString(16)}`])
			yield* rpc(node, "anvil_setNextBlockBaseFeePerGas", ["0x12345"])
			yield* rpc(node, "anvil_setBlockGasLimit", ["0xa00000"])
			yield* rpc(node, "anvil_setChainId", ["0x2a"])

			const first = yield* send(node, { to })
			expect(yield* slots(node, to, 7)).toEqual(yield* expected(node, first))
			expect((yield* slots(node, to, 7)).slice(0, 6)).toEqual([target, 2n, 0xa00000n, 0x12345n, 0n, 42n])

			yield* rpc(node, "anvil_setBlockTimestampInterval", ["0xc"])
			const second = yield* send(node, { to })
			expect(yield* slots(node, to, 7)).toEqual(yield* expected(node, second))
			expect((yield* slots(node, to, 1))[0]).toBe(target + 12n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reach constructors", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			// Store TIMESTAMP and NUMBER, then deploy empty code.
			const hash = yield* send(node, { data: "0x425f55436001555f5ff3" })
			const receipt = yield* rpc<Json>(node, "eth_getTransactionReceipt", [hash])
			const [timestamp, number] = yield* expected(node, hash)
			expect(yield* slots(node, String(receipt.contractAddress), 2)).toEqual([timestamp, number])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("describe the next block when mining is manual", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const to = yield* deploy(node, initcode(record("42", "43")))
			yield* rpc(node, "evm_setAutomine", [false])
			const target = 5_000_000_000n
			yield* rpc(node, "evm_setNextBlockTimestamp", [`0x${target.toString(16)}`])
			const hash = yield* send(node, { to })
			expect(yield* slots(node, to, 2)).toEqual([target, 2n])
			yield* rpc(node, "anvil_mine", [])
			expect(yield* slots(node, to, 2)).toEqual((yield* expected(node, hash)).slice(0, 2))
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})

describe("block values seen without a transaction", () => {
	it.effect("eth_call and debug_traceCall read the latest block", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* rpc(node, "anvil_setCoinbase", [COINBASE])
			yield* rpc(node, "anvil_mine", ["0x3"])
			// Pending settings must not leak into reads of the latest block.
			yield* rpc(node, "evm_setNextBlockTimestamp", ["0x12a05f200"])
			yield* rpc(node, "anvil_setCoinbase", [`0x${"11".repeat(20)}`])
			const head = yield* rpc<Json>(node, "eth_getBlockByNumber", ["latest", false])
			for (const [op, value] of [
				["42", head.timestamp],
				["43", "0x3"],
				["41", COINBASE],
				["48", head.baseFeePerGas],
			] as const) {
				const call = { data: `0x${read(op)}` }
				expect(yield* rpc(node, "eth_call", [call, "latest"])).toBe(word(BigInt(String(value))))
				expect(yield* rpc<Json>(node, "debug_traceCall", [call, "latest", {}])).toMatchObject({
					returnValue: word(BigInt(String(value))),
				})
			}
			expect(yield* rpc(node, "eth_call", [{ data: `0x${read("3a")}`, gasPrice: "0x7" }])).toBe(word(7n))
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("eth_estimateGas runs in the next block, where the transaction would land", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			// Revert unless TIMESTAMP > 4,000,000,000.
			const to = yield* deploy(node, initcode("63ee6b28004211600d575f5ffd5b00"))
			const tx = { from: node.accounts[0]?.address, to }
			expect((yield* Effect.flip(rpc(node, "eth_estimateGas", [tx])))._tag).toBe("CallRevertedError")
			yield* rpc(node, "evm_setNextBlockTimestamp", ["0x12a05f200"])
			const gas = yield* rpc(node, "eth_estimateGas", [tx])
			const receipt = yield* rpc<Json>(node, "eth_getTransactionReceipt", [yield* send(node, { to, gas })])
			expect(receipt).toMatchObject({ status: "0x1", gasUsed: gas })
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("debug_traceTransaction replays the original block and gas price", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			for (const [index, op] of CONTEXT.entries()) {
				const to = yield* deploy(node, initcode(read(op)))
				const hash = yield* send(node, { to, gasPrice: "0x77359400" })
				const value = (yield* expected(node, hash))[index] ?? -1n
				yield* rpc(node, "anvil_setCoinbase", [`0x${"0a".repeat(19)}0${index}`])
				yield* rpc(node, "anvil_setChainId", [`0x${(index + 50).toString(16)}`])
				yield* rpc(node, "anvil_mine", ["0x5"])
				expect(yield* rpc<Json>(node, "debug_traceTransaction", [hash])).toMatchObject({ returnValue: word(value) })
			}
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})

describe("BLOCKHASH on a node", () => {
	it.effect("returns the hash that eth_getBlockByNumber reports", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* rpc(node, "anvil_mine", ["0x3"])
			const hashAt = (n: string) => rpc(node, "eth_call", [{ data: `0x60${n}40${RETURN_TOP}` }])
			const block = yield* rpc<Json>(node, "eth_getBlockByNumber", ["0x2", false])
			expect(yield* hashAt("02")).toBe(block.hash)
			expect(yield* hashAt("03")).toBe(word(0n))
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reports a missing pre-fork block instead of returning zero", () => {
		const upstream = Layer.succeed(HttpTransportService, {
			request: () => Effect.succeed("0x0"),
			batchRequest: (calls) => Effect.succeed(calls.map(() => "0x0")),
		})
		return Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* rpc(node, "anvil_mine", ["0x1"])
			const hashAt = (n: string) => rpc(node, "eth_call", [{ data: `0x60${n}40${RETURN_TOP}` }])
			const start = yield* rpc<Json>(node, "eth_getBlockByNumber", ["0x64", false])
			expect(yield* hashAt("64")).toBe(start.hash)
			const error = yield* Effect.flip(hashAt("63"))
			expect(error.message).toContain("BLOCKHASH: block 99 is not stored locally")
		}).pipe(Effect.provide(TevmNode.ForkTestWithTransport({ chainId: 1n, blockNumber: 100n }, upstream)))
	})
})

describe("anvil_setCoinbase", () => {
	it.effect("sets the miner of later blocks and rejects malformed addresses", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* rpc(node, "anvil_setCoinbase", [COINBASE])
			for (const invalid of [undefined, null, 1, "", "0x", `0x${"c0".repeat(19)}`, `0x${"zz".repeat(20)}`]) {
				const error = yield* Effect.flip(rpc(node, "anvil_setCoinbase", [invalid]))
				expect(error._tag).toBe("InvalidParamsError")
			}
			yield* rpc(node, "anvil_mine", ["0x2"])
			const miners = yield* Effect.all(
				["0x0", "0x1", "0x2"].map((n) => rpc<Json>(node, "eth_getBlockByNumber", [n, false])),
			)
			expect(miners.map((block) => block.miner)).toEqual([`0x${"00".repeat(20)}`, COINBASE, COINBASE])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
