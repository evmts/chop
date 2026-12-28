import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { decodeSignedTransaction } from "../handlers/sendRawTransaction.js"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

const TO = `0x${"22".repeat(20)}`
const STRANGER = `0x${"33".repeat(20)}`
const UNKNOWN = `0x${"99".repeat(32)}`
/** Emits an empty log without topics. */
const EMITTER = "0x60006000a000"
const local = Effect.provide(TevmNode.LocalTest())

const setup = Effect.gen(function* () {
	const node = yield* TevmNodeService
	const rpc = <A = unknown>(method: string, ...params: unknown[]) =>
		Effect.map(methodRouter(node)(method, params), (result) => result as A)
	const rejection = (method: string, ...params: unknown[]) => Effect.flip(rpc(method, ...params))
	const [from = "", second = ""] = yield* rpc<string[]>("eth_accounts")
	const send = (tx: object = {}) => rpc<string>("eth_sendTransaction", { from, to: TO, value: "0x1", ...tx })
	const head = rpc<{ number: string; hash: string; timestamp: string }>("eth_getBlockByNumber", "latest", false)
	const clock = Effect.map(head, ({ timestamp }) => BigInt(timestamp))
	return { rpc, rejection, from, second, send, head, clock }
})

describe("block and transaction reads", () => {
	it.effect("return the receipts of a block in order", () =>
		Effect.gen(function* () {
			const { rpc, send, head } = yield* setup
			yield* rpc("evm_setAutomine", false)
			const hashes = [yield* send(), yield* send(), yield* send()]
			yield* rpc("evm_mine")
			const { number, hash } = yield* head
			const expected = yield* Effect.forEach(hashes, (tx) => rpc("eth_getTransactionReceipt", tx))
			for (const block of [number, hash, "latest", { blockHash: hash }, { blockNumber: number }]) {
				expect(yield* rpc("eth_getBlockReceipts", block)).toEqual(expected)
			}
			expect(yield* rpc("eth_getBlockReceipts", "earliest")).toEqual([])
			for (const block of ["0x99", UNKNOWN]) expect(yield* rpc("eth_getBlockReceipts", block)).toBeNull()
		}).pipe(local),
	)

	it.effect("return the signed bytes of a transaction that has them", () =>
		Effect.gen(function* () {
			const { rpc, from, send } = yield* setup
			const hash = yield* send()
			const raw = yield* rpc<string>("eth_getRawTransactionByHash", hash)
			expect(yield* decodeSignedTransaction(raw)).toMatchObject({
				params: { from: from.toLowerCase() },
				envelope: { hash },
			})

			yield* rpc("anvil_impersonateAccount", STRANGER)
			yield* rpc("anvil_addBalance", STRANGER, "0xde0b6b3a7640000")
			expect(yield* rpc("eth_getRawTransactionByHash", yield* send({ from: STRANGER }))).toBeNull()
			expect(yield* rpc("eth_getRawTransactionByHash", UNKNOWN)).toBeNull()
		}).pipe(local),
	)

	it.effect("answer the constants of a local chain", () =>
		Effect.gen(function* () {
			const { rpc, head } = yield* setup
			expect(yield* rpc("eth_syncing")).toBe(false)
			expect(yield* rpc("eth_blobBaseFee")).toBe("0x1")
			expect(yield* rpc("eth_getUncleCountByBlockNumber", "latest")).toBe("0x0")
			expect(yield* rpc("eth_getUncleCountByBlockHash", (yield* head).hash)).toBe("0x0")
			expect(yield* rpc("eth_getUncleCountByBlockHash", UNKNOWN)).toBeNull()
		}).pipe(local),
	)

	it.effect("return every log of a filter, also after a poll", () =>
		Effect.gen(function* () {
			const { rpc, rejection, send } = yield* setup
			yield* rpc("anvil_setCode", TO, EMITTER)
			const id = yield* rpc("eth_newFilter", { fromBlock: "earliest", address: TO })
			yield* send()
			yield* send()
			expect(yield* rpc("eth_getFilterChanges", id)).toHaveLength(2)
			expect(yield* rpc("eth_getFilterChanges", id)).toHaveLength(0)
			expect(yield* rpc("eth_getFilterLogs", id)).toHaveLength(2)
			expect((yield* rejection("eth_getFilterLogs", yield* rpc("eth_newBlockFilter")))._tag).toBe("InvalidParamsError")
			expect((yield* rejection("eth_getFilterLogs", "0x99"))._tag).toBe("InvalidParamsError")
		}).pipe(local),
	)

	it.effect("show waiting transactions by sender and nonce", () =>
		Effect.gen(function* () {
			const { rpc, from, second, send } = yield* setup
			yield* rpc("evm_setAutomine", false)
			const fees = { gas: "0x5208", maxFeePerGas: "0x3b9aca00" }
			const hashes = [yield* send(fees), yield* send(fees)]
			yield* send({ ...fees, from: second })
			expect(yield* rpc("txpool_status")).toEqual({ pending: "0x3", queued: "0x0" })
			const { pending } = yield* rpc<{ pending: Record<string, object> }>("txpool_content")
			expect(pending[from.toLowerCase()]).toMatchObject({
				0: { hash: hashes[0] },
				1: { hash: hashes[1], blockHash: null },
			})
			const inspected = yield* rpc<{ pending: Record<string, object> }>("txpool_inspect")
			expect(inspected.pending[second.toLowerCase()]).toEqual({ 0: `${TO}: 1 wei + 21000 gas × 1000000000 wei` })
			yield* rpc("evm_mine")
			expect(yield* rpc("txpool_content")).toEqual({ pending: {}, queued: {} })
		}).pipe(local),
	)
})

describe("transactions for a later nonce", () => {
	it.effect("wait, and run in order once the gap closes", () =>
		Effect.gen(function* () {
			const { rpc, from } = yield* setup
			const send = (nonce: number, fee = "0x77359400", tip = "0x1") =>
				rpc("eth_sendTransaction", {
					...{ from, to: TO, value: "0x1", gas: "0x5208" },
					...{ nonce: `0x${nonce.toString(16)}`, maxFeePerGas: fee, maxPriorityFeePerGas: tip },
				})
			const third = yield* send(2)
			const second = yield* send(1)
			const { queued } = yield* rpc<{ queued: Record<string, object> }>("txpool_content")
			expect(queued[from.toLowerCase()]).toMatchObject({ 1: { hash: second }, 2: { hash: third } })
			expect(yield* rpc("eth_blockNumber")).toBe("0x0")

			const first = yield* send(0)
			for (const [index, hash] of [first, second, third].entries()) {
				expect(yield* rpc("eth_getTransactionReceipt", hash)).toMatchObject({
					blockNumber: `0x${index + 1}`,
					status: "0x1",
				})
			}
			expect(yield* rpc("eth_getTransactionCount", from)).toBe("0x3")
		}).pipe(local),
	)

	it.effect("can be replaced, dropped and reverted", () =>
		Effect.gen(function* () {
			const { rpc, rejection, from } = yield* setup
			const tx = (fee: string, tip: string) => ({
				...{ from, to: TO, gas: "0x5208", nonce: "0x5" },
				...{ maxFeePerGas: fee, maxPriorityFeePerGas: tip },
			})
			const queued = Effect.map(rpc<{ queued: string }>("txpool_status"), (status) => status.queued)
			const old = yield* rpc("eth_sendTransaction", tx("0x77359400", "0x2"))
			// The same transaction again changes nothing.
			expect(yield* rpc("eth_sendTransaction", tx("0x77359400", "0x2"))).toBe(old)
			for (const [fee, tip] of [
				["0x77359400", "0x3"],
				["0x77359401", "0x2"],
			] as const) {
				expect((yield* rejection("eth_sendTransaction", tx(fee, tip))).message).toContain("underpriced")
			}
			const snapshot = yield* rpc("evm_snapshot")
			const better = yield* rpc("eth_sendTransaction", tx("0x77359401", "0x3"))
			expect(yield* rpc("eth_getTransactionByHash", old)).toBeNull()
			expect(yield* queued).toBe("0x1")
			expect(yield* rpc("anvil_dropTransaction", better)).toBe(true)
			expect(yield* queued).toBe("0x0")
			yield* rpc("evm_revert", snapshot)
			expect(yield* rpc("eth_getTransactionByHash", old)).toMatchObject({ hash: old })
			yield* rpc("anvil_dropAllTransactions")
			expect(yield* queued).toBe("0x0")
		}).pipe(local),
	)

	it.effect("are forgotten once their nonce has passed", () =>
		Effect.gen(function* () {
			const { rpc, from } = yield* setup
			yield* rpc("eth_sendTransaction", { from, to: TO, gas: "0x5208", nonce: "0x1" })
			yield* rpc("anvil_setNonce", from, "0x4")
			yield* rpc("eth_sendTransaction", { from, to: TO, gas: "0x5208" })
			expect(yield* rpc("txpool_status")).toEqual({ pending: "0x0", queued: "0x0" })
			expect(yield* rpc("eth_getTransactionCount", from)).toBe("0x5")
		}).pipe(local),
	)
})

describe("development controls", () => {
	it.effect("add to a balance and set a nonce", () =>
		Effect.gen(function* () {
			const { rpc, rejection } = yield* setup
			for (const amount of ["0x5", 6]) yield* rpc("anvil_addBalance", STRANGER, amount)
			expect(yield* rpc("eth_getBalance", STRANGER)).toBe("0xb")
			expect((yield* rejection("anvil_addBalance", STRANGER, "-1"))._tag).toBe("InvalidParamsError")
			yield* rpc("evm_setAccountNonce", STRANGER, "0x5")
			expect(yield* rpc("eth_getTransactionCount", STRANGER)).toBe("0x5")
		}).pipe(local),
	)

	it.effect("report the mining mode", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			const modes = Effect.all([rpc("anvil_getAutomine"), rpc("hardhat_getAutomine"), rpc("anvil_getIntervalMining")])
			expect(yield* modes).toEqual([true, true, null])
			yield* rpc("evm_setIntervalMining", 60_000)
			expect(yield* modes).toEqual([false, false, 60])
		}).pipe(local),
	)

	it.effect("give a mined block the requested timestamp", () =>
		Effect.gen(function* () {
			const { rpc, rejection, clock, head } = yield* setup
			yield* rpc("evm_mine", 4_000_000_000)
			expect(yield* clock).toBe(4_000_000_000n)
			yield* rpc("evm_mine", "0xee6b2864")
			expect(yield* clock).toBe(4_000_000_100n)
			yield* rpc("evm_mine", { timestamp: 4_000_001_000, blocks: 3 })
			expect((yield* head).number).toBe("0x5")
			expect(yield* clock).toBeGreaterThanOrEqual(4_000_001_002n)
			expect(yield* clock).toBeLessThan(4_000_001_010n)
			expect((yield* rejection("evm_mine", 4_000_000_000))._tag).toBe("InvalidParamsError")
			expect((yield* head).number).toBe("0x5")
		}).pipe(local),
	)

	it.effect("continue the clock from an explicit timestamp", () =>
		Effect.gen(function* () {
			const { rpc, send, clock } = yield* setup
			// Without this, increaseTime would add to a clock that is decades behind the chain.
			yield* rpc("evm_setNextBlockTimestamp", 4_000_000_000)
			yield* send()
			expect(yield* clock).toBe(4_000_000_000n)
			yield* rpc("evm_increaseTime", 3600)
			yield* send()
			expect(yield* clock).toBeGreaterThanOrEqual(4_000_003_600n)
			expect(yield* clock).toBeLessThan(4_000_003_610n)
			yield* rpc("anvil_setTime", 4_100_000_000)
			yield* rpc("evm_mine")
			expect(yield* clock).toBeGreaterThanOrEqual(4_100_000_000n)
			expect(yield* clock).toBeLessThan(4_100_000_010n)
		}).pipe(local),
	)

	it.effect("space the blocks of anvil_mine by its interval", () =>
		Effect.gen(function* () {
			const { rpc, clock } = yield* setup
			yield* rpc("evm_mine", 4_000_000_000)
			yield* rpc("anvil_mine", "0x3", "0x64")
			const last = yield* clock
			expect(last).toBeGreaterThanOrEqual(4_000_000_300n)
			expect(last).toBeLessThan(4_000_000_310n)
			const { timestamp } = yield* rpc<{ timestamp: string }>("eth_getBlockByNumber", "0x2", false)
			expect(last - BigInt(timestamp)).toBeGreaterThanOrEqual(200n)
			// The clock keeps the time that passed.
			yield* rpc("evm_mine")
			expect(yield* clock).toBeGreaterThan(last)
			expect(yield* clock).toBeLessThan(4_000_000_310n)
		}).pipe(local),
	)
})
