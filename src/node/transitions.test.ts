import { describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Ref } from "effect"
import { expect, vi } from "vitest"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import { sendTransactionHandler } from "../handlers/sendTransaction.js"
import { methodRouter } from "../procedures/router.js"
import { handleRequest } from "../rpc/handler.js"
import { ForkRpcError, type HttpTransportApi, HttpTransportService, TevmNode, TevmNodeService } from "./index.js"

const target = `0x${"00".repeat(19)}42`
const other = `0x${"11".repeat(20)}`
const created = "0x5fbdb2315678afecb367f032d93f642f64180aa3"
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`
const local = TevmNode.LocalTest()
const setup = Effect.gen(function* () {
	const node = yield* TevmNodeService
	const rpc = methodRouter(node)
	const from = node.accounts[0]!.address
	const account = (address: string) => node.hostAdapter.getAccount(hexToBytes(address))
	const send = (params: Record<string, unknown>) => rpc("eth_sendTransaction", [{ from, ...params }])
	const dump = () => node.hostAdapter.dumpState()
	return { node, rpc, from, account, send, dump }
})

describe("canonical node transitions", () => {
	it.effect("drops pending deployments, transfers and storage writes without state changes", () =>
		Effect.gen(function* () {
			const { rpc, node, send, dump, account, from } = yield* setup
			yield* rpc("anvil_setCode", [target, "0x60423160005500"])
			yield* rpc("evm_setAutomine", [false])
			const before = yield* dump()
			const hash = yield* send({ input: "0x60016000f3" })
			expect(yield* dump()).toEqual(before)
			yield* rpc("anvil_dropTransaction", [hash])
			yield* send({ to: other, value: 7 })
			yield* send({ to: target, value: 7 })
			expect(yield* dump()).toEqual(before)
			yield* rpc("anvil_dropAllTransactions", [])
			expect(yield* dump()).toEqual(before)
			yield* send({ input: "0x60016000f3" })
			yield* send({ to: other, value: 7 })
			yield* send({ to: target, value: 7 })
			yield* node.mining.mine()
			expect((yield* account(from)).nonce).toBe(3n)
			expect((yield* account(other)).balance).toBe(7n)
			expect((yield* account(created)).code).toHaveLength(1)
			expect(yield* rpc("eth_getStorageAt", [target, "0x0"])).toBe(word(7))
		}).pipe(Effect.provide(local)),
	)

	it.effect("makes value visible only to the current execution and discards reverted writes", () =>
		Effect.gen(function* () {
			const { rpc, send, account, from } = yield* setup
			yield* rpc("anvil_setBalance", [target, 5])
			yield* rpc("anvil_setCode", [target, "0x60423160005260206000f3"])
			expect(yield* rpc("eth_call", [{ from, to: target, value: 7 }])).toBe(word(12))
			expect(yield* rpc("eth_call", [{ from: target, to: target, value: 1 }])).toBe(word(5))
			expect((yield* account(target)).balance).toBe(5n)
			yield* rpc("anvil_setCode", [target, "0x60423160005560006000fd"])
			const reverted = yield* send({ to: target, value: 7 })
			expect(yield* rpc("eth_getTransactionReceipt", [reverted])).toMatchObject({ status: "0x0" })
			expect((yield* account(target)).balance).toBe(5n)
			expect(yield* rpc("eth_getStorageAt", [target, "0x0"])).toBe(word(0))
		}).pipe(Effect.provide(local)),
	)

	it.effect("records each transaction's own pre-state in same-block execution order", () =>
		Effect.gen(function* () {
			const { rpc, node, send } = yield* setup
			// Increment slot zero and return the new value.
			yield* rpc("anvil_setCode", [target, "0x60005460010160005560005460005260206000f3"])
			yield* node.mining.setAutomine(false)
			const first = yield* send({ to: target })
			const second = yield* send({ to: target, gasPrice: 2000000000 })
			expect((yield* node.mining.mine())[0]?.transactionHashes).toEqual([first, second])
			yield* rpc("anvil_setStorageAt", [target, "0x0", "0x63"])
			expect(yield* rpc("debug_traceTransaction", [first])).toMatchObject({ returnValue: word(1) })
			expect(yield* rpc("debug_traceTransaction", [second])).toMatchObject({ returnValue: word(2) })
		}).pipe(Effect.provide(local)),
	)

	it.effect("consumes next-block settings only after a successful automatic block", () =>
		Effect.gen(function* () {
			const { rpc, node, send } = yield* setup
			const timestamp = (yield* node.blockchain.getHead()).timestamp + 100n
			yield* rpc("anvil_setMinGasPrice", [3000000000])
			yield* rpc("anvil_setNextBlockBaseFeePerGas", [2000000000])
			yield* rpc("evm_setNextBlockTimestamp", [timestamp])
			yield* Effect.flip(send({ to: target, gasPrice: 2999999999 }))
			yield* Effect.flip(send({ to: target, gasPrice: 3000000000, maxFeePerGas: 3000000000 }))
			yield* send({ to: target, gasPrice: 3000000000 })
			expect(yield* node.blockchain.getHead()).toMatchObject({ timestamp, baseFeePerGas: 2000000000n })
			expect(yield* Ref.get(node.nodeConfig.nextBlockTimestamp)).toBeUndefined()
			expect(yield* Ref.get(node.nodeConfig.nextBlockBaseFeePerGas)).toBeUndefined()
			yield* Effect.flip(rpc("evm_mine", [timestamp]))
			yield* Effect.flip(rpc("anvil_setBlockTimestampInterval", [0]))
			yield* rpc("anvil_mine", [2, 3])
			expect((yield* node.blockchain.getHead()).timestamp).toBe(timestamp + 6n)
		}).pipe(Effect.provide(local)),
	)

	it.effect("reconsiders pending nonces and fees on every block", () =>
		Effect.gen(function* () {
			const { node, rpc, send, account, from } = yield* setup
			yield* rpc("evm_setAutomine", [false])
			yield* rpc("anvil_setBlockGasLimit", [21000])
			yield* rpc("anvil_setCoinbase", [other])
			const a = yield* send({ to: target, gas: 21000, maxFeePerGas: 3000000000, maxPriorityFeePerGas: 2 })
			const b = yield* send({ to: target, gas: 21000, gasPrice: 4000000000 })
			const c = yield* rpc("eth_sendTransaction", [
				{ from: node.accounts[1]!.address, to: target, gasPrice: 3000000000 },
			])
			yield* rpc("anvil_setNextBlockBaseFeePerGas", [2000000000])
			const blocks = yield* node.mining.mine(3)
			expect(blocks.map((block) => block.transactionHashes)).toEqual([[c], [a], [b]])
			expect(yield* node.txPool.getPendingHashes()).toEqual([])
			expect((yield* account(from)).nonce).toBe(2n)
			expect(yield* rpc("eth_getTransactionReceipt", [a])).toMatchObject({ effectiveGasPrice: "0x77359402" })
			expect(yield* rpc("eth_getBlockByNumber", ["latest"])).toMatchObject({ miner: other })
			expect(yield* rpc("eth_feeHistory", [1, "0x2", [0, 50, 100]])).toMatchObject({
				oldestBlock: "0x2",
				reward: [["0x2", "0x2", "0x2"]],
			})
		}).pipe(Effect.provide(local)),
	)

	it.effect("retains mined history when an explicit nonce is reused", () =>
		Effect.gen(function* () {
			const { rpc, send, from } = yield* setup
			const first = yield* send({ to: target, value: 1 })
			const block = yield* rpc("eth_getBlockByNumber", ["0x1", true])
			yield* rpc("anvil_setNonce", [from, 0])
			expect(yield* send({ to: other, value: 2 })).not.toBe(first)
			expect(yield* rpc("eth_getBlockByNumber", ["0x1", true])).toEqual(block)
			expect(yield* rpc("eth_getTransactionReceipt", [first])).toMatchObject({ blockNumber: "0x1", to: target })
		}).pipe(Effect.provide(local)),
	)

	for (const [method, value] of [
		["anvil_setCode", "0x00"],
		["anvil_setNonce", "0x1"],
	] as const) {
		it.effect(`protects an occupied CREATE address after ${method}`, () =>
			Effect.gen(function* () {
				const { rpc, send, dump } = yield* setup
				yield* rpc(method, [created, value])
				yield* rpc("anvil_setStorageAt", [created, "0x0", "0x2a"])
				const before = (yield* dump())[created]
				const hash = yield* send({ data: "0x60006000a000", value: 2 })
				expect(yield* rpc("eth_getTransactionReceipt", [hash])).toMatchObject({
					status: "0x0",
					contractAddress: null,
					logs: [],
				})
				expect((yield* dump())[created]).toEqual(before)
			}).pipe(Effect.provide(local)),
		)
	}

	it.effect("reverts coordinated snapshots and resets back to funded genesis", () =>
		Effect.gen(function* () {
			const { rpc, send, dump, node } = yield* setup
			const initial = yield* dump()
			const before = yield* rpc("anvil_nodeInfo", [])
			yield* node.mining.setAutomine(false)
			const pending = yield* send({ to: target })
			const snap = yield* rpc("evm_snapshot", [])
			const child = yield* rpc("evm_snapshot", [])
			yield* node.mining.mine(2)
			yield* node.mining.setAutomine(true)
			yield* rpc("anvil_setChainId", [999])
			expect(yield* rpc("net_version", [])).toBe("999")
			expect(yield* rpc("eth_chainId", [])).toBe("0x3e7")
			yield* rpc("evm_revert", [snap])
			expect(yield* node.txPool.getPendingHashes()).toEqual([pending])
			expect(yield* rpc("eth_getTransactionReceipt", [pending])).toBeNull()
			expect(yield* rpc("anvil_nodeInfo", [])).toEqual({ ...(before as object), miningMode: "manual" })
			yield* Effect.flip(rpc("evm_revert", [child]))
			const old = yield* rpc("evm_snapshot", [])
			const filter = yield* rpc("eth_newBlockFilter", [])
			yield* node.mining.mine()
			yield* rpc("anvil_reset", [])
			yield* Effect.flip(rpc("evm_revert", [old]))
			yield* Effect.flip(rpc("eth_getFilterChanges", [filter]))
			expect(yield* rpc("eth_getTransactionByHash", [pending])).toBeNull()
			expect(yield* rpc("anvil_nodeInfo", [])).toEqual(before)
			expect(yield* dump()).toEqual(initial)
		}).pipe(Effect.provide(local)),
	)

	it.effect("normalizes storage words, validates imports atomically and reverts imports", () =>
		Effect.gen(function* () {
			const { rpc, dump, account } = yield* setup
			const entry = { code: "0x60005460005260206000f3", nonce: "0x1", balance: "0x7", storage: { "0x0": "0x2a" } }
			const original = yield* dump()
			const key = `0x${"AB".repeat(20)}`
			for (const malformed of [{ balance: "-1" }, { storage: { invalid: "0x1" } }, { code: "0xgg" }]) {
				yield* Effect.flip(rpc("anvil_loadState", [{ [key]: entry, [target]: { ...entry, ...malformed } }]))
				expect(yield* dump()).toEqual(original)
			}
			const snap = yield* rpc("evm_snapshot", [])
			yield* rpc("anvil_loadState", [{ [key]: entry }])
			const hash = bytesToHex((yield* account(key)).codeHash)
			yield* rpc("anvil_setCode", [key, entry.code])
			expect(bytesToHex((yield* account(key)).codeHash)).toBe(hash)
			expect(yield* rpc("eth_call", [{ to: key }])).toBe(word(42))
			for (const slot of ["0x0", "0x00", word(0)]) expect(yield* rpc("eth_getStorageAt", [key, slot])).toBe(word(42))
			yield* rpc("evm_revert", [snap])
			expect(yield* dump()).toEqual(original)
		}).pipe(Effect.provide(local)),
	)

	it.effect("validates transactions, computes access costs and preserves mined traces", () =>
		Effect.gen(function* () {
			const { rpc, send, dump, from } = yield* setup
			const before = yield* dump()
			for (const tx of [
				{ to: "0x1" },
				{ value: "-1" },
				{ data: "0xgg" },
				{ input: "0x00", data: "0x01" },
				{ type: 4 },
				{ value: 1n << 256n },
				{ gasPrice: 1 },
				{ maxFeePerGas: 1000000000, maxPriorityFeePerGas: 1000000001 },
				{ data: `0x${"00".repeat(49153)}` },
			])
				yield* Effect.flip(send(tx))
			yield* Effect.flip(rpc("anvil_setStorageAt", [target, "0x0", "-1"]))
			expect(yield* dump()).toEqual(before)
			const accessList = [{ address: target, storageKeys: [word(0)] }]
			expect(yield* rpc("eth_estimateGas", [{ to: target, accessList }])).toBe("0x62d4")
			const input = `0x${"00".repeat(49152)}`
			expect((yield* Effect.flip(rpc("eth_estimateGas", [{ from, input: `${input}00` }])))._tag).toBe(
				"InvalidParamsError",
			)
			const gas = yield* rpc("eth_estimateGas", [{ from, input }])
			const deployment = yield* send({ input, gas })
			expect(yield* rpc("eth_getTransactionReceipt", [deployment])).toMatchObject({ status: "0x1", gasUsed: gas })
			for (const data of ["0x60ef6000526001601ff3", "0x60006000fd"])
				yield* Effect.flip(rpc("eth_estimateGas", [{ data }]))
			yield* rpc("anvil_setCode", [target, "0x600100"])
			const failed = yield* send({ to: target, gas: 21000 })
			const ok = yield* send({ to: target, gas: 21003 })
			yield* rpc("anvil_setCode", [target, "0x60006000fd"])
			expect(yield* rpc("debug_traceTransaction", [failed])).toMatchObject({ failed: true, gas: "0x5208" })
			expect(yield* rpc("debug_traceTransaction", [ok])).toMatchObject({ failed: false, gas: "0x520b" })
		}).pipe(Effect.provide(local)),
	)

	it.effect("handles notification batches, malformed resets and revert bytes", () =>
		Effect.gen(function* () {
			const { node, rpc } = yield* setup
			const request = (body: unknown) => handleRequest(node)(JSON.stringify(body))
			const notice = { jsonrpc: "2.0", method: "evm_mine" }
			expect(yield* request([notice, notice])).toBe("")
			const replies = JSON.parse(yield* request([notice, { ...notice, method: "eth_chainId", id: null }, {}]))
			expect(replies).toEqual([
				{ jsonrpc: "2.0", id: null, result: "0x7a69" },
				expect.objectContaining({ error: expect.objectContaining({ code: -32600 }) }),
			])
			for (const [method, params] of [
				["anvil_reset", {}],
				["evm_setAutomine", ["false"]],
				["eth_getBalance", [target, "0x9"]],
			]) {
				expect(JSON.parse(yield* request({ ...notice, method, params, id: 1 }))).toMatchObject({
					error: { code: -32602 },
				})
			}
			expect(yield* rpc("eth_blockNumber", [])).toBe("0x3")
			const call = (input: string) => request({ ...notice, method: "eth_call", params: [{ input }], id: 1 })
			expect(JSON.parse(yield* call("0x602a6000526001601ffd"))).toMatchObject({ error: { code: 3, data: "0x2a" } })
			expect(JSON.parse(yield* call("0x602a6000526001601ff3"))).toMatchObject({ result: "0x2a" })
		}).pipe(Effect.provide(local)),
	)

	it.effect("pending filters observe admissions once, including automined transactions", () =>
		Effect.gen(function* () {
			const { rpc, send } = yield* setup
			yield* rpc("evm_setAutomine", [false])
			yield* send({ to: other })
			const id = yield* rpc("eth_newPendingTransactionFilter", [])
			const poll = () => rpc("eth_getFilterChanges", [id])
			expect(yield* poll()).toEqual([])
			const pending = yield* send({ to: target })
			expect(yield* poll()).toEqual([pending])
			expect(yield* poll()).toEqual([])
			yield* rpc("evm_setAutomine", [true])
			const mined = yield* send({ to: other })
			expect(yield* poll()).toEqual([mined])
		}).pipe(Effect.provide(local)),
	)
})

it.effect("rolls back earlier calls in a manual block if a later fork read fails", () =>
	Effect.gen(function* () {
		let online = false
		const transport = Layer.succeed(HttpTransportService, {
			request: () => Effect.succeed("0x0"),
			batchRequest: (requests: Parameters<HttpTransportApi["batchRequest"]>[0]) =>
				Effect.gen(function* () {
					if (!online && requests[0]?.params[0] === other) {
						return yield* Effect.fail(new ForkRpcError({ method: "batch", message: "unavailable" }))
					}
					return ["0x0", "0x0", "0x"]
				}),
		})
		yield* Effect.gen(function* () {
			const { node, rpc, send, dump, account } = yield* setup
			yield* node.mining.setAutomine(false)
			yield* rpc("anvil_setCode", [target, "0x602a60005500"])
			const before = yield* dump()
			const first = yield* send({ to: target, value: 1 })
			const second = yield* send({ to: other, value: 2 })
			yield* Effect.flip(rpc("evm_mine", []))
			expect(yield* dump()).toEqual(before)
			expect(yield* node.txPool.getPendingHashes()).toEqual([first, second])
			expect(yield* rpc("eth_getTransactionReceipt", [first])).toBeNull()
			expect(yield* rpc("eth_blockNumber", [])).toBe("0x0")
			online = true
			yield* rpc("evm_mine", [])
			expect(yield* rpc("eth_getStorageAt", [target, "0x0"])).toBe(word(42))
			expect((yield* account(other)).balance).toBe(2n)
		}).pipe(Effect.provide(TevmNode.ForkTestWithTransport({ blockNumber: 1n }, transport)))
	}),
)

it.effect("serializes cold fork reads and rolls back a failed deployment lookup", () =>
	Effect.gen(function* () {
		const entered = yield* Deferred.make<void>()
		const release = yield* Deferred.make<void>()
		let reads = 0
		const transport = Layer.succeed(HttpTransportService, {
			request: () => Effect.succeed("0x0"),
			batchRequest: () =>
				Effect.gen(function* () {
					reads++
					if (reads === 1) return yield* Effect.fail(new ForkRpcError({ method: "batch", message: "unavailable" }))
					if (reads === 3) {
						yield* Deferred.succeed(entered, undefined)
						yield* Deferred.await(release)
					}
					return ["0x0", "0x0", "0x"]
				}),
		})
		yield* Effect.gen(function* () {
			const { rpc, node, from, account, dump } = yield* setup
			const before = yield* dump()
			yield* Effect.flip(rpc("eth_sendTransaction", [{ from, data: "0x00", value: 1 }]))
			expect(yield* dump()).toEqual(before)
			expect(yield* node.txPool.getPendingHashes()).toEqual([])
			expect(yield* rpc("eth_blockNumber", [])).toBe("0x0")
			const send = sendTransactionHandler(node)
			const { hash } = yield* send({ from, data: "0x00" })
			expect((yield* node.txPool.getReceipt(hash)).contractAddress).toBe(created)
			const balance = (yield* account(from)).balance
			const first = yield* Effect.fork(send({ from, to: target, value: 7n }))
			yield* Deferred.await(entered)
			const second = yield* Effect.fork(send({ from, to: other, value: 8n }))
			yield* Deferred.succeed(release, undefined)
			const a = yield* Fiber.join(first)
			const b = yield* Fiber.join(second)
			expect(a.hash).not.toBe(b.hash)
			expect((yield* node.txPool.getTransaction(a.hash)).nonce).toBe(1n)
			expect((yield* node.txPool.getTransaction(b.hash)).nonce).toBe(2n)
			expect((yield* account(from)).balance).toBe(balance - 42000n * 1000000000n - 15n)
			expect((yield* account(target)).balance).toBe(7n)
			expect((yield* account(other)).balance).toBe(8n)
		}).pipe(Effect.provide(TevmNode.ForkTestWithTransport({ blockNumber: 1n }, transport)))
	}),
)

it("replaces and cancels interval mining and consumes one-shot settings", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
	try {
		const node = await Effect.runPromise(Effect.provide(TevmNodeService, local))
		const height = () => Effect.runPromise(node.blockchain.getHeadBlockNumber())
		const next = (await Effect.runPromise(node.blockchain.getHead())).timestamp + 10n
		await Effect.runPromise(Ref.set(node.nodeConfig.nextBlockTimestamp, next))
		await Effect.runPromise(node.mining.setIntervalMining(100))
		await vi.advanceTimersByTimeAsync(200)
		expect(await height()).toBe(2n)
		expect((await Effect.runPromise(node.blockchain.getBlockByNumber(1n))).timestamp).toBe(next)
		await Effect.runPromise(node.mining.setIntervalMining(250))
		await vi.advanceTimersByTimeAsync(250)
		expect(await height()).toBe(3n)
		await Effect.runPromise(node.mining.setAutomine(true))
		await vi.advanceTimersByTimeAsync(500)
		expect(await height()).toBe(3n)
		await Effect.runPromise(node.mining.setIntervalMining(10))
		await Effect.runPromise(node.mining.close())
		await vi.advanceTimersByTimeAsync(100)
		expect(await height()).toBe(3n)
	} finally {
		vi.useRealTimers()
	}
})
