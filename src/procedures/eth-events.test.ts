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

	it.effect("bounds eth_getFilterChanges by inclusive numeric fromBlock/toBlock in a single poll", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf } = yield* setup
			const deployed = yield* receiptOf(yield* send({ data: INIT }))
			const head = BigInt(deployed.blockNumber as string)
			const at = (offset: bigint) => `0x${(head + offset).toString(16)}`

			const range = yield* rpc("eth_newFilter", [{ address: EMITTER, fromBlock: at(2n), toBlock: at(3n) }])
			const single = yield* rpc("eth_newFilter", [{ address: EMITTER, fromBlock: at(2n), toBlock: at(2n) }])
			const fromOnly = yield* rpc("eth_newFilter", [{ address: EMITTER, fromBlock: at(3n) }])
			const toOnly = yield* rpc("eth_newFilter", [{ address: EMITTER, toBlock: at(2n) }])

			const first = yield* receiptOf(yield* send({ to: EMITTER }))
			const second = yield* receiptOf(yield* send({ to: EMITTER }))
			const third = yield* receiptOf(yield* send({ to: EMITTER }))
			const fourth = yield* receiptOf(yield* send({ to: EMITTER }))
			const receipts = [first, second, third, fourth]
			expect(receipts.map((r) => r.blockNumber)).toEqual([at(1n), at(2n), at(3n), at(4n)])
			expect(receipts.map((r) => r.logs.length)).toEqual([2, 2, 2, 2])

			expect(yield* rpc("eth_getFilterChanges", [range])).toEqual([...second.logs, ...third.logs])
			expect(yield* rpc("eth_getFilterChanges", [single])).toEqual(second.logs)
			expect(yield* rpc("eth_getFilterChanges", [fromOnly])).toEqual([...third.logs, ...fourth.logs])
			expect(yield* rpc("eth_getFilterChanges", [toOnly])).toEqual([...first.logs, ...second.logs])

			for (const id of [range, single, fromOnly, toOnly]) {
				expect(yield* rpc("eth_getFilterChanges", [id])).toEqual([])
			}
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("does not replay logs when a bounded filter is polled before, inside and after its range", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf } = yield* setup
			const deployed = yield* receiptOf(yield* send({ data: INIT }))
			const head = BigInt(deployed.blockNumber as string)
			const at = (offset: bigint) => `0x${(head + offset).toString(16)}`
			const filterId = yield* rpc("eth_newFilter", [{ address: EMITTER, fromBlock: at(2n), toBlock: at(3n) }])
			const poll = rpc("eth_getFilterChanges", [filterId])
			expect(yield* poll).toEqual([])

			for (const offset of [1n, 2n, 3n, 4n, 5n]) {
				const receipt = yield* receiptOf(yield* send({ to: EMITTER }))
				expect(receipt.blockNumber).toBe(at(offset))
				expect(receipt.logs).toHaveLength(2)
				const inRange = offset >= 2n && offset <= 3n
				expect(yield* poll).toEqual(inRange ? receipt.logs : [])
				expect(yield* poll).toEqual([])
			}
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("keeps latest log filters live as the head advances", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf } = yield* setup
			const deployed = yield* receiptOf(yield* send({ data: INIT }))
			const next = `0x${(BigInt(deployed.blockNumber as string) + 1n).toString(16)}`
			const filterIds = [
				yield* rpc("eth_newFilter", [{ address: EMITTER, fromBlock: "latest", toBlock: "latest" }]),
				yield* rpc("eth_newFilter", [{ address: EMITTER, toBlock: "latest" }]),
				yield* rpc("eth_newFilter", [{ address: EMITTER, fromBlock: next, toBlock: "latest" }]),
			]

			// One block between polls, then two, so a "latest" frozen at creation or at the first poll fails.
			for (const blocks of [1, 2]) {
				const expected: Json[] = []
				for (let i = 0; i < blocks; i++) {
					const receipt = yield* receiptOf(yield* send({ to: EMITTER }))
					expect(receipt.logs).toHaveLength(2)
					expected.push(...receipt.logs)
				}
				for (const id of filterIds) {
					expect(yield* rpc("eth_getFilterChanges", [id])).toEqual(expected)
					expect(yield* rpc("eth_getFilterChanges", [id])).toEqual([])
				}
			}
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reads explicit historical ranges once while a default filter starts after installation", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf } = yield* setup
			yield* send({ data: INIT })
			const past = yield* receiptOf(yield* send({ to: EMITTER }))
			const all = yield* rpc("eth_newFilter", [{ fromBlock: "earliest", topics: [null, word(7)] }])
			const first = yield* rpc("eth_newFilter", [{ fromBlock: past.blockNumber, toBlock: past.blockNumber }])
			const live = yield* rpc("eth_newFilter", [{}])
			const current = yield* rpc("eth_newFilter", [{ fromBlock: "latest", toBlock: "latest" }])
			const next = yield* receiptOf(yield* send({ to: EMITTER }))
			expect(yield* rpc("eth_getFilterChanges", [all])).toEqual([past.logs[0], next.logs[0]])
			expect(yield* rpc("eth_getFilterChanges", [first])).toEqual(past.logs)
			expect(yield* rpc("eth_getFilterChanges", [live])).toEqual(next.logs)
			expect(yield* rpc("eth_getFilterChanges", [current])).toEqual([...past.logs, ...next.logs])
			for (const id of [all, first, live, current]) {
				expect(yield* rpc("eth_getFilterChanges", [id])).toEqual([])
			}
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("matches a reference log scan across all small block ranges and poll boundaries", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf } = yield* setup
			yield* send({ data: INIT })
			const emit = () => send({ to: EMITTER }).pipe(Effect.flatMap(receiptOf))
			const history = [(yield* emit()).logs, (yield* emit()).logs].flat()
			const filters = []
			const hex = (n: number) => `0x${n.toString(16)}`
			// Include inverted intervals, the genesis boundary, and bounds beyond the head.
			for (let start = 0; start <= 8; start++) {
				for (let end = 0; end <= 8; end++) {
					const id = yield* rpc("eth_newFilter", [{ fromBlock: hex(start), toBlock: hex(end) }])
					filters.push({ id, start, end })
				}
			}
			for (const count of [0, 1, 0, 3]) {
				for (let i = 0; i < count; i++) history.push(...(yield* emit()).logs)
				for (const { id, start, end } of filters) {
					const expected = history.filter((log) => {
						const block = Number(log.blockNumber)
						return start <= block && block <= end
					})
					expect(yield* rpc("eth_getFilterChanges", [id])).toEqual(expected)
				}
				history.length = 0
			}
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("uses the local head for safe and finalized in direct and installed log filters", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf, getLogs } = yield* setup
			yield* send({ data: INIT })
			const first = yield* receiptOf(yield* send({ to: EMITTER }))
			const bounds = { fromBlock: "safe", toBlock: "finalized" }
			expect(yield* getLogs(bounds)).toEqual(first.logs)
			const id = yield* rpc("eth_newFilter", [bounds])
			const second = yield* receiptOf(yield* send({ to: EMITTER }))
			expect(yield* rpc("eth_getFilterChanges", [id])).toEqual([...first.logs, ...second.logs])
			expect(yield* getLogs(bounds)).toEqual(second.logs)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("does not silently turn an empty block tag into genesis", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			for (const method of ["eth_getLogs", "eth_newFilter"]) {
				for (const criteria of [{ fromBlock: "" }, { toBlock: " " }]) {
					const error = yield* rpc(method, [criteria]).pipe(Effect.flip)
					expect(String(error)).toContain("Empty filter block")
				}
			}
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("rejects negative block bounds before installing a filter", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			for (const criteria of [{ fromBlock: "-1" }, { toBlock: "-2" }]) {
				const error = yield* rpc("eth_newFilter", [criteria]).pipe(Effect.flip)
				expect(String(error)).toContain("Negative filter block number")
			}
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

	for (const kind of ["log", "block"] as const) {
		it.effect(`delivers a replacement block once to a ${kind} filter even without an intermediate poll`, () =>
			Effect.gen(function* () {
				const { rpc, send, receiptOf } = yield* setup
				yield* send({ data: INIT })
				const id = kind === "log" ? yield* rpc("eth_newFilter", [{}]) : yield* rpc("eth_newBlockFilter", [])
				const poll = () => rpc("eth_getFilterChanges", [id])
				const snapshot = yield* rpc("evm_snapshot", [])
				yield* send({ to: EMITTER })
				yield* send({ to: EMITTER })
				expect(yield* poll()).toHaveLength(kind === "log" ? 4 : 2)
				expect(yield* rpc("evm_revert", [snapshot])).toBe(true)
				const next = yield* receiptOf(yield* send({ to: EMITTER }))
				expect(yield* poll()).toEqual(kind === "log" ? next.logs : [next.blockHash])
				expect(yield* poll()).toEqual([])
			}).pipe(Effect.provide(TevmNode.LocalTest())),
		)
	}

	it.effect("keeps unread history and does not replay already delivered retained logs on revert", () =>
		Effect.gen(function* () {
			const { rpc, send, receiptOf } = yield* setup
			yield* send({ data: INIT })
			const first = yield* receiptOf(yield* send({ to: EMITTER }))
			const snapshot = yield* rpc("evm_snapshot", [])
			const read = yield* rpc("eth_newFilter", [{ fromBlock: "earliest" }])
			const unread = yield* rpc("eth_newFilter", [{ fromBlock: "earliest", toBlock: first.blockNumber }])
			expect(yield* rpc("eth_getFilterChanges", [read])).toEqual(first.logs)
			yield* send({ to: EMITTER })
			yield* rpc("evm_revert", [snapshot])
			expect(yield* rpc("eth_getFilterChanges", [read])).toEqual([])
			expect(yield* rpc("eth_getFilterChanges", [unread])).toEqual(first.logs)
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
				// PUSH1 gas + LOG base + LOG topics + 3 data bytes + first memory word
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

	it.effect("fails on stack underflow and out-of-range memory", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			for (const [code, message] of [
				["0x6000a0", "LOG0: stack underflow"],
				["0x60006000a1", "LOG1: stack underflow"],
				// CODECOPY(0x1e, 0, 2) makes memory word 0 equal 0x6002, used as the size (memory is 4096 bytes)
				["0x60026000601e396000516000a0", "LOG0: memory out of range"],
			] as const) {
				const params = { bytecode: hexToBytes(code) }
				expect((yield* evm.executeAsync(params, {}).pipe(Effect.flip)).message).toBe(message)
				expect((yield* evm.executeWithTrace(params, {}).pipe(Effect.flip)).message).toBe(message)
			}
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})
