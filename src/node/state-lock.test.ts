import { describe, it } from "@effect/vitest"
import { Effect, Fiber, TestClock } from "effect"
import { expect } from "vitest"
import { hexToBytes } from "../evm/conversions.js"
import { handleRequest } from "../rpc/handler.js"
import { fundAccount } from "../tui/views/accounts-data.js"
import { mineBlock } from "../tui/views/blocks-data.js"
import { setStorageValue } from "../tui/views/state-inspector-data.js"
import { TevmNode, TevmNodeService, type TevmNodeShape } from "./index.js"

const request = (method: string, params: readonly unknown[] = []) => ({ jsonrpc: "2.0", id: 1, method, params })
/** One HTTP request body, single or batch. */
const post = (node: TevmNodeShape, body: unknown) =>
	handleRequest(node)(JSON.stringify(body)).pipe(Effect.map((raw) => JSON.parse(raw)))
const rpc = (node: TevmNodeShape, method: string, params?: readonly unknown[]) =>
	post(node, request(method, params)).pipe(Effect.map((response) => response.result))
const together = <A, E>(effects: readonly Effect.Effect<A, E>[]) => Effect.all(effects, { concurrency: "unbounded" })

// With calldata, add one to slots 0 and 1. Without it, return slot 0 minus slot 1, pausing for
// 30 account reads between the two.
const pauses = Array.from({ length: 30 }, (_, i) => `60${(i + 64).toString(16)}3150`).join("")
const read = `5f54${pauses}600154035f5260205ff3`
const pair = `0x3660${(4 + read.length / 2).toString(16)}57${read}5b5f546001015f5560015460010160015500`
const PAIR = `0x${"c0".repeat(20)}`
const increment = (node: TevmNodeShape) =>
	request("eth_sendTransaction", [{ from: node.accounts[0]?.address, to: PAIR, data: "0x01", gas: "0x186a0" }])

describe("state lock", () => {
	it.effect("applies every one of 20 simultaneous contract transactions", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* rpc(node, "anvil_setCode", [PAIR, pair])
			const replies = yield* together(Array.from({ length: 20 }, () => post(node, increment(node))))
			expect(new Set(replies.map(({ result }) => result)).size).toBe(20)
			expect(BigInt(yield* rpc(node, "eth_getStorageAt", [PAIR, "0x0"]))).toBe(20n)
			expect(yield* rpc(node, "eth_getTransactionCount", [node.accounts[0]?.address])).toBe("0x14")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("never runs eth_call across a transaction that lands in between", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* rpc(node, "anvil_setCode", [PAIR, pair])
			const call = request("eth_call", [{ to: PAIR, gas: "0xf4240" }])
			const bodies = Array.from({ length: 10 }, () => [call, increment(node), call]).flat()
			const replies = yield* together(bodies.map((body) => post(node, body)))
			const differences = replies.filter((_, i) => i % 3 !== 1).map(({ result }) => result)
			expect(new Set(differences)).toEqual(new Set([`0x${"00".repeat(32)}`]))
			expect(BigInt(yield* rpc(node, "eth_getStorageAt", [PAIR, "0x1"]))).toBe(10n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("shows each read in a batch the transactions before it", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* rpc(node, "anvil_setCode", [PAIR, pair])
			const count = request("eth_getStorageAt", [PAIR, "0x0"])
			const replies: { result: string }[] = yield* post(
				node,
				Array.from({ length: 8 }, () => [increment(node), count]).flat(),
			)
			const counts = replies.filter((_, i) => i % 2 === 1).map(({ result }) => Number(result))
			expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("holds a scheduled block back until the change in progress ends", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* rpc(node, "evm_setIntervalMining", [10])
			yield* node.stateLock.exclusive(
				Effect.gen(function* () {
					yield* TestClock.adjust(10)
					expect(yield* node.blockchain.getHeadBlockNumber()).toBe(0n)
				}),
			)
			yield* Effect.yieldNow().pipe(Effect.repeatN(100))
			expect(yield* rpc(node, "eth_blockNumber")).toBe("0x1")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("holds terminal UI changes back until the change in progress ends", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const slot = `0x${"00".repeat(32)}`
			const settle = Effect.yieldNow().pipe(Effect.repeatN(100))
			const state = Effect.gen(function* () {
				const account = yield* node.hostAdapter.getAccount(hexToBytes(PAIR))
				const word = yield* node.hostAdapter.getStorage(hexToBytes(PAIR), hexToBytes(slot))
				return [account.balance, word, yield* node.blockchain.getHeadBlockNumber()]
			})
			const actions = yield* node.stateLock.exclusive(
				Effect.gen(function* () {
					yield* node.hostAdapter.setAccount(hexToBytes(PAIR), {
						nonce: 1n,
						balance: 1n,
						codeHash: new Uint8Array(32),
						code: new Uint8Array(0),
					})
					const running = yield* Effect.forkAll([
						fundAccount(node, PAIR, 5n),
						setStorageValue(node, PAIR, slot, 7n),
						mineBlock(node),
					])
					yield* settle
					expect(yield* state).toEqual([1n, 0n, 0n])
					return running
				}),
			)
			yield* Fiber.join(actions)
			expect(yield* state).toEqual([6n, 7n, 1n])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("releases the lock after a failed change and a failed read", () =>
		Effect.gen(function* () {
			const { stateLock } = yield* TevmNodeService
			yield* Effect.flip(stateLock.exclusive(Effect.fail("change")))
			yield* Effect.flip(stateLock.shared(Effect.fail("read")))
			expect(yield* stateLock.exclusive(Effect.succeed("free"))).toBe("free")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("rejects a gas limit above the block's before running the code", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			// JUMPDEST, PUSH0, JUMP: runs until the gas is gone.
			yield* rpc(node, "anvil_setCode", [PAIR, "0x5b5f56"])
			const from = node.accounts[0]?.address
			const transaction = { from, to: PAIR, gas: "0x38d7ea4c68000", gasPrice: "0x3b9aca00" }
			const response = yield* post(node, request("eth_sendTransaction", [transaction]))
			expect(response.error.message).toContain("block gas limit")
			expect(yield* rpc(node, "eth_getTransactionCount", [from])).toBe("0x0")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
