/**
 * Changes to one node must not interleave.
 *
 * A change reads state, may pause (an upstream fork read, or the Effect scheduler
 * during a long execution) and then writes. Two clients whose changes overlap must
 * get the same result as if they had taken turns.
 */

import { describe, it } from "@effect/vitest"
import { Effect, Fiber, Layer } from "effect"
import { expect } from "vitest"
import { HttpTransportService } from "../node/fork/http-transport.js"
import { TevmNode, TevmNodeService, type TevmNodeShape } from "../node/index.js"
import { handleRequest } from "../rpc/handler.js"

const RECIPIENTS = [1, 2, 3, 4].map((n) => `0x${"be".repeat(19)}0${n}`)
const UNREACHABLE = `0x${"de".repeat(20)}`

/** An upstream whose replies arrive on a later event-loop turn, as real network replies do. */
const slowUpstream = Layer.succeed(HttpTransportService, {
	request: () => Effect.promise(() => new Promise<unknown>((resolve) => setImmediate(resolve, "0x0"))),
	batchRequest: (calls) =>
		Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve))).pipe(
			Effect.map(() => {
				if (calls.some((call) => call.params[0] === UNREACHABLE)) throw new Error("upstream down")
				return calls.map((call) => (call.method === "eth_getCode" ? "0x" : "0x0"))
			}),
		),
})
const FORK_BLOCK = 100
const ForkNode = TevmNode.ForkTestWithTransport({ chainId: 1n, blockNumber: BigInt(FORK_BLOCK) }, slowUpstream)

/** The block number a fork reports after mining `mined` blocks. */
const forkBlock = (mined: number) => `0x${(FORK_BLOCK + mined).toString(16)}`

const request = (method: string, params: readonly unknown[] = []) => ({ jsonrpc: "2.0", id: 1, method, params })

const send = (node: TevmNodeShape, body: unknown) =>
	handleRequest(node)(JSON.stringify(body)).pipe(Effect.map((raw) => JSON.parse(raw)))

/** One request, as its own HTTP POST would be handled. */
const rpc = (node: TevmNodeShape, method: string, params?: readonly unknown[]) =>
	send(node, request(method, params)).pipe(Effect.map((response) => response.result))

const together = <A, E>(effects: readonly Effect.Effect<A, E>[]) => Effect.all(effects, { concurrency: "unbounded" })

describe("methodRouter — overlapping changes to one node", () => {
	it.effect("mines every transaction sent concurrently from one account on a fork", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const from = node.accounts[0]?.address
			const before = BigInt(yield* rpc(node, "eth_getBalance", [from]))

			const hashes: string[] = yield* together(
				RECIPIENTS.map((to) => rpc(node, "eth_sendTransaction", [{ from, to, value: "0x64" }])),
			)

			expect(new Set(hashes).size).toBe(4)
			expect(yield* rpc(node, "eth_getTransactionCount", [from])).toBe("0x4")
			expect(yield* rpc(node, "eth_blockNumber")).toBe(forkBlock(4))

			// The sender pays for all four transfers and all four fees
			let paid = 0n
			for (const [i, hash] of hashes.entries()) {
				const receipt = yield* rpc(node, "eth_getTransactionReceipt", [hash])
				expect(receipt).toMatchObject({ status: "0x1", to: RECIPIENTS[i] })
				expect((yield* rpc(node, "eth_getBlockByNumber", [receipt.blockNumber, false])).transactions).toEqual([hash])
				paid += 100n + BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)
			}
			expect(before - BigInt(yield* rpc(node, "eth_getBalance", [from]))).toBe(paid)
		}).pipe(Effect.provide(ForkNode)),
	)

	it.effect("keeps every field when one account's balance, nonce and code are set concurrently on a fork", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const address = RECIPIENTS[0]
			yield* together([
				rpc(node, "anvil_setBalance", [address, "0x5"]),
				rpc(node, "hardhat_setNonce", [address, "0x7"]),
				rpc(node, "anvil_setCode", [address, "0x00"]),
			])
			expect(yield* rpc(node, "eth_getBalance", [address])).toBe("0x5")
			expect(yield* rpc(node, "eth_getTransactionCount", [address])).toBe("0x7")
			expect(yield* rpc(node, "eth_getCode", [address])).toBe("0x00")
		}).pipe(Effect.provide(ForkNode)),
	)

	it.effect("gives long-running transactions in one local batch successive nonces, in request order", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const from = node.accounts[0]?.address
			const to = RECIPIENTS[0]
			// PUSH1 0, SLOAD — 700 times, then STOP: long enough for the scheduler to switch fibers midway
			yield* rpc(node, "anvil_setCode", [to, `0x${"600054".repeat(700)}00`])

			const responses: { result: string }[] = yield* send(
				node,
				["0x1", "0x2", "0x3"].map((value) => request("eth_sendTransaction", [{ from, to, value }])),
			)

			const sent = yield* together(responses.map(({ result }) => rpc(node, "eth_getTransactionByHash", [result])))
			expect(sent.map(({ nonce, value }) => [nonce, value])).toEqual([
				["0x0", "0x1"],
				["0x1", "0x2"],
				["0x2", "0x3"],
			])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("lets a read see the changes that precede it in its batch", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const from = node.accounts[0]?.address
			const [, , balance, blockNumber] = yield* send(node, [
				request("eth_sendTransaction", [{ from, to: RECIPIENTS[0], value: "0x1" }]),
				request("hardhat_setBalance", [RECIPIENTS[1], "0x5"]),
				request("eth_getBalance", [RECIPIENTS[1]]),
				request("eth_blockNumber"),
			])
			expect(balance.result).toBe("0x5")
			expect(blockNumber.result).toBe(forkBlock(1))
		}).pipe(Effect.provide(ForkNode)),
	)

	it.effect("mines every block requested by two overlapping anvil_mine calls", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* together([rpc(node, "anvil_mine", [1000]), rpc(node, "anvil_mine", [1000])])
			expect(yield* rpc(node, "eth_blockNumber")).toBe("0x7d0")
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("resets once the changes sent before it finish, then accepts new ones", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const from = node.accounts[0]?.address
			const transfer = { from, to: RECIPIENTS[0], value: "0x1" }
			// The transfer waits for the upstream, so a reset that ignored the lock would overtake it
			const [sent, reset] = yield* together([rpc(node, "eth_sendTransaction", [transfer]), rpc(node, "anvil_reset")])
			expect(sent).toMatch(/^0x[0-9a-f]{64}$/)
			expect(reset).toBeNull()
			expect(yield* rpc(node, "eth_blockNumber")).toBe(forkBlock(0))
			expect(yield* rpc(node, "eth_getTransactionCount", [from])).toBe("0x0")

			yield* rpc(node, "eth_sendTransaction", [transfer])
			expect(yield* rpc(node, "eth_blockNumber")).toBe(forkBlock(1))
		}).pipe(Effect.provide(ForkNode)),
	)

	it.effect("queues a read behind a pending change and releases the lock after an upstream failure", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const from = node.accounts[0]?.address
			const failing = yield* Effect.fork(send(node, request("anvil_setBalance", [UNREACHABLE, "0x1"])))
			const waiting = yield* Effect.fork(rpc(node, "eth_sendTransaction", [{ from, to: RECIPIENTS[0], value: "0x1" }]))
			// The read joins the queue behind both changes and must observe the successful one.
			const read = yield* Effect.fork(rpc(node, "eth_blockNumber"))

			expect((yield* Fiber.join(failing)).error.message).toContain("upstream down")
			expect(yield* Fiber.join(waiting)).toMatch(/^0x[0-9a-f]{64}$/)
			expect(yield* Fiber.join(read)).toBe(forkBlock(1))
			expect(yield* rpc(node, "eth_blockNumber")).toBe(forkBlock(1))
		}).pipe(Effect.provide(ForkNode)),
	)
})
