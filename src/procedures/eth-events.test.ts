import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import { EvmWasmService, EvmWasmTest } from "../evm/wasm.js"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

type Json = Record<string, unknown>

const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`
// keccak256("Transfer(address,address,uint256)"), stored after the runtime code
const TRANSFER = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
// CREATE address of anvil account 0 at nonce 0
const EMITTER = "0x5fbdb2315678afecb367f032d93f642f64180aa3"

// Emits LOG2(data = TRANSFER, topics = [TRANSFER, 7]). Then reverts when calldata is non-empty,
// otherwise emits an anonymous LOG0 without data.
//   00 PUSH1 0x20 PUSH1 0x21 PUSH1 0 CODECOPY
//   07 PUSH1 7 PUSH1 0 MLOAD
//   0c PUSH1 0x20 PUSH1 0 LOG2
//   11 CALLDATASIZE PUSH1 0x1b JUMPI
//   15 PUSH1 0 PUSH1 0 LOG0 STOP
//   1b JUMPDEST PUSH1 0 PUSH1 0 REVERT
//   21 TRANSFER
const RUNTIME = `60206021600039600760005160206000a236601b5760006000a0005b60006000fd${TRANSFER}`
// CODECOPY(0, 0x0c, 0x41) RETURN(0, 0x41)
const INIT = `0x6041600c60003960416000f3${RUNTIME}`

const setup = Effect.gen(function* () {
	const rpc = methodRouter(yield* TevmNodeService)
	const [from] = (yield* rpc("eth_accounts", [])) as string[]
	const send = (tx: Json) => rpc("eth_sendTransaction", [{ from, ...tx }]).pipe(Effect.map((h) => h as string))
	const receiptOf = (hash: string) =>
		rpc("eth_getTransactionReceipt", [hash]).pipe(Effect.map((r) => r as Json & { logs: Json[] }))
	const getLogs = (filter: Json) => rpc("eth_getLogs", [filter]).pipe(Effect.map((l) => l as Json[]))
	return { rpc, send, receiptOf, getLogs }
})

describe("contract events in the in-process devnet", () => {
	it.effect("persists emitted logs in the receipt, eth_getLogs and log filters", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf, getLogs } = yield* setup
			expect((yield* receiptOf(yield* send({ data: INIT }))).contractAddress).toBe(EMITTER)
			const filterId = yield* rpc("eth_newFilter", [{ address: EMITTER }])

			const hash = yield* send({ to: EMITTER })
			const receipt = yield* receiptOf(hash)
			const position = {
				address: EMITTER,
				blockNumber: receipt.blockNumber,
				blockHash: receipt.blockHash,
				transactionHash: hash,
				transactionIndex: "0x0",
				removed: false,
			}
			const transfer = { ...position, topics: [`0x${TRANSFER}`, word(7)], data: `0x${TRANSFER}`, logIndex: "0x0" }
			const anonymous = { ...position, topics: [], data: "0x", logIndex: "0x1" }
			expect(receipt.status).toBe("0x1")
			expect(receipt.logs).toEqual([transfer, anonymous])

			expect(yield* getLogs({ fromBlock: "earliest", toBlock: "latest" })).toEqual([transfer, anonymous])
			expect(yield* getLogs({ blockHash: receipt.blockHash })).toEqual([transfer, anonymous])
			expect(yield* getLogs({ fromBlock: "earliest", topics: [`0x${TRANSFER}`, word(7)] })).toEqual([transfer])
			expect(yield* getLogs({ fromBlock: "earliest", topics: [null, word(8)] })).toEqual([])
			expect(yield* getLogs({ topics: [null] })).toEqual([transfer])
			expect(yield* getLogs({ topics: [[]] })).toEqual([transfer])
			expect(yield* getLogs({ topics: [null, null, null] })).toEqual([])
			expect(yield* getLogs({ fromBlock: "earliest", address: `0x${"11".repeat(20)}` })).toEqual([])

			expect(yield* rpc("eth_getFilterChanges", [filterId])).toEqual([transfer, anonymous])
			expect(yield* rpc("eth_getFilterChanges", [filterId])).toEqual([])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("records constructor events at the created address", () =>
		Effect.gen(function* () {
			const { send, receiptOf } = yield* setup
			// PUSH1 9 PUSH1 0 PUSH1 0 LOG1 STOP
			const receipt = yield* receiptOf(yield* send({ data: "0x600960006000a100" }))
			expect(receipt.logs).toMatchObject([{ address: EMITTER, topics: [word(9)], data: "0x" }])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reports an event from block 1 once and leaves the genesis block in place", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf, getLogs } = yield* setup
			const genesis = yield* rpc("eth_getBlockByNumber", ["0x0", false])
			const { logs } = yield* receiptOf(yield* send({ data: "0x600960006000a100" }))
			expect(logs).toHaveLength(1)
			expect(yield* getLogs({ fromBlock: "earliest" })).toEqual(logs)
			expect(yield* rpc("eth_getBlockByNumber", ["0x0", false])).toEqual(genesis)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("discards events from reverted, out-of-gas and eth_call executions", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf, getLogs } = yield* setup
			yield* send({ data: INIT })

			const reverted = yield* receiptOf(yield* send({ to: EMITTER, data: "0x01" }))
			expect(reverted).toMatchObject({ status: "0x0", logs: [] })
			// Enough to emit LOG2, but LOG0 exceeds the remaining gas. Neither event can survive.
			const outOfGas = yield* receiptOf(yield* send({ to: EMITTER, gas: "0x57b2" }))
			expect(outOfGas).toMatchObject({ status: "0x0", logs: [] })
			yield* rpc("eth_call", [{ to: EMITTER }, "latest"])

			expect(yield* getLogs({ fromBlock: "earliest" })).toEqual([])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("numbers logs across all transactions in a block", () =>
		Effect.gen(function* () {
			const { rpc, send, getLogs } = yield* setup
			yield* send({ data: INIT })
			yield* rpc("evm_setAutomine", [false])
			const first = yield* send({ to: EMITTER })
			const second = yield* send({ to: EMITTER })
			expect(yield* getLogs({ fromBlock: "earliest" })).toEqual([])
			yield* rpc("evm_mine", [])

			const logs = yield* getLogs({})
			expect(logs.map((l) => [l.transactionHash, l.transactionIndex, l.logIndex])).toEqual([
				[first, "0x0", "0x0"],
				[first, "0x0", "0x1"],
				[second, "0x1", "0x2"],
				[second, "0x1", "0x3"],
			])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reports each log once when evm_revert causes a transaction hash to be reused", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf, getLogs } = yield* setup
			yield* send({ data: INIT })
			const snapshot = yield* rpc("evm_snapshot", [])
			const before = yield* send({ to: EMITTER })
			yield* rpc("evm_revert", [snapshot])
			const after = yield* send({ to: EMITTER })
			expect(after).toBe(before)

			const { logs } = yield* receiptOf(after)
			expect(logs).toHaveLength(2)
			expect(yield* getLogs({ fromBlock: "earliest" })).toEqual(logs)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})

describe("LOG opcodes in the mini EVM", () => {
	const run = (bytecode: string) =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const params = { bytecode: hexToBytes(bytecode), address: hexToBytes(EMITTER) }
			const plain = yield* evm.executeAsync(params, {})
			const { structLogs, ...traced } = yield* evm.executeWithTrace(params, {})
			expect(traced).toEqual(plain)
			return { ...plain, structLogs }
		})

	for (let n = 0; n <= 4; n++) {
		it.effect(`LOG${n} pops ${n} topics in order and charges gas, traced and untraced`, () =>
			Effect.gen(function* () {
				// Push topics n..1, then size 3 and offset 0
				const topics = Array.from({ length: n }, (_, i) => `60${(n - i).toString(16).padStart(2, "0")}`).join("")
				const result = yield* run(`0x${topics}60036000a${n}`)
				const [log] = result.logs ?? []
				expect(log?.topics.map(bytesToHex)).toEqual(Array.from({ length: n }, (_, i) => word(i + 1)))
				expect(log?.data).toEqual(new Uint8Array(3))
				// PUSH1 gas + LOG base + LOG topics + 3 data bytes + one word of memory
				expect(result.gasUsed).toBe(BigInt(3 * (n + 2) + 375 + 375 * n + 24 + 3))
				expect(result.structLogs.at(-1)).toMatchObject({ op: `LOG${n}`, gasCost: BigInt(375 * (n + 1) + 24 + 3) })
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}

	it.effect("copies event data before later memory writes and preserves it on RETURN", () =>
		Effect.gen(function* () {
			// MSTORE(0, 42), LOG0(31, 1), MSTORE(0, 7), RETURN(31, 1).
			const result = yield* run("0x602a6000526001601fa060076000526001601ff3")
			expect(result.logs?.[0]?.data).toEqual(Uint8Array.of(42))
			expect(result.output).toEqual(Uint8Array.of(7))
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("fails on stack underflow and unaffordable memory", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			for (const [code, message] of [
				["0x6000a0", "LOG0: stack underflow"],
				["0x60006000a1", "LOG1: stack underflow"],
				// LOG0(0, NOT(0))
				["0x6000196000a0", "Out of gas"],
			] as const) {
				const params = { bytecode: hexToBytes(code) }
				expect((yield* evm.executeAsync(params, {}).pipe(Effect.flip)).message).toBe(message)
				expect((yield* evm.executeWithTrace(params, {}).pipe(Effect.flip)).message).toBe(message)
			}
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})
