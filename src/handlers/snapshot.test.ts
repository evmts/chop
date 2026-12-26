import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { hexToBytes } from "../evm/conversions.js"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { sendTransactionHandler } from "./sendTransaction.js"
import { revertHandler, snapshotHandler } from "./snapshot.js"

const TEST_ADDR = hexToBytes(`0x${"00".repeat(19)}01`)
const ONE_ETH = 1_000_000_000_000_000_000n

const mkAccount = (balance: bigint) => ({
	nonce: 0n,
	balance,
	codeHash: new Uint8Array(32),
	code: new Uint8Array(0),
})

describe("snapshotHandler", () => {
	it.effect("returns a positive snapshot ID", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const id = yield* snapshotHandler(node)()
			expect(id).toBeGreaterThan(0)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})

describe("revertHandler", () => {
	it.effect("returns true on success", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			const id = yield* snapshotHandler(node)()
			const result = yield* revertHandler(node)(id)
			expect(result).toBe(true)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("full balance cycle: set -> snapshot -> change -> revert -> original", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService

			// Set initial balance
			yield* node.hostAdapter.setAccount(TEST_ADDR, mkAccount(ONE_ETH))

			// Snapshot
			const snapId = yield* snapshotHandler(node)()

			// Change balance
			yield* node.hostAdapter.setAccount(TEST_ADDR, mkAccount(2n * ONE_ETH))
			const changed = yield* node.hostAdapter.getAccount(TEST_ADDR)
			expect(changed.balance).toBe(2n * ONE_ETH)

			// Revert
			const ok = yield* revertHandler(node)(snapId)
			expect(ok).toBe(true)

			// Verify original balance
			const restored = yield* node.hostAdapter.getAccount(TEST_ADDR)
			expect(restored.balance).toBe(ONE_ETH)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})

const RECIPIENT = `0x${"22".repeat(20)}`

const manualNode = Effect.gen(function* () {
	const node = yield* TevmNodeService
	yield* node.mining.setAutomine(false)
	return node
})

type TestNode = Effect.Effect.Success<typeof manualNode>

const required = <T>(value: T | undefined): T => {
	if (value === undefined) throw new Error("Missing fixture account or mined block")
	return value
}

const transfer = (node: TestNode, value: bigint, accountIndex = 0) =>
	sendTransactionHandler(node)({
		from: required(node.accounts[accountIndex]).address,
		to: RECIPIENT,
		value,
	})

const mineOne = (node: TestNode) => Effect.map(node.mining.mine(), (blocks) => required(blocks[0]))

const recipientBalance = (node: TestNode) =>
	Effect.map(node.hostAdapter.getAccount(hexToBytes(RECIPIENT)), (account) => account.balance)

const isMissing = (lookup: Effect.Effect<unknown, unknown>) =>
	Effect.match(lookup, { onFailure: () => true, onSuccess: () => false })

describe("revertHandler: chain and transaction pool rollback (#65)", () => {
	it.effect("restores head, balances and nonce after an automined transfer", () =>
		Effect.gen(function* () {
			const node = yield* TevmNodeService
			yield* node.mining.setAutomine(true)
			const senderAddress = hexToBytes(required(node.accounts[0]).address)
			const headBefore = yield* node.blockchain.getHead()
			const senderBefore = yield* node.hostAdapter.getAccount(senderAddress)
			const { balance, nonce } = senderBefore

			const snapId = yield* snapshotHandler(node)()
			yield* transfer(node, ONE_ETH)
			expect(yield* node.blockchain.getHeadBlockNumber()).toBe(headBefore.number + 1n)

			expect(yield* revertHandler(node)(snapId)).toBe(true)

			expect(yield* node.blockchain.getHeadBlockNumber()).toBe(headBefore.number)
			expect(yield* node.blockchain.getHead()).toEqual(headBefore)
			expect((yield* node.blockchain.getLatestBlock()).hash).toBe(headBefore.hash)
			expect(yield* node.blockchain.getBlock(headBefore.hash)).toEqual(headBefore)
			const senderAfter = yield* node.hostAdapter.getAccount(senderAddress)
			expect(senderAfter.balance).toBe(balance)
			expect(senderAfter.nonce).toBe(nonce)
			expect(yield* recipientBalance(node)).toBe(0n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("removes reverted empty blocks from number and hash lookups", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const base = yield* mineOne(node)
			const snapId = yield* snapshotHandler(node)()
			const reverted = yield* node.mining.mine(3)
			expect(reverted).toHaveLength(3)

			expect(yield* revertHandler(node)(snapId)).toBe(true)

			for (const block of reverted) {
				expect(yield* isMissing(node.blockchain.getBlockByNumber(block.number))).toBe(true)
				expect(yield* isMissing(node.blockchain.getBlock(block.hash))).toBe(true)
			}
			expect((yield* node.blockchain.getBlockByNumber(base.number)).hash).toBe(base.hash)
			expect((yield* node.blockchain.getBlock(base.hash)).number).toBe(base.number)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("removes every transaction and receipt in a reverted block without re-queuing them", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const snapId = yield* snapshotHandler(node)()
			const first = yield* transfer(node, ONE_ETH, 0)
			const second = yield* transfer(node, 2n * ONE_ETH, 1)
			const block = yield* mineOne(node)
			for (const { hash } of [first, second]) {
				expect((yield* node.txPool.getReceipt(hash)).blockHash).toBe(block.hash)
			}

			expect(yield* revertHandler(node)(snapId)).toBe(true)

			for (const { hash } of [first, second]) {
				expect(yield* isMissing(node.txPool.getReceipt(hash))).toBe(true)
				expect(yield* isMissing(node.txPool.getTransaction(hash))).toBe(true)
			}
			expect(yield* node.txPool.getPendingHashes()).toEqual([])
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("discards a transfer that is still pending at revert", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const base = yield* node.blockchain.getHead()
			const snapId = yield* snapshotHandler(node)()
			const { hash } = yield* transfer(node, ONE_ETH)
			expect(yield* node.txPool.getPendingHashes()).toEqual([hash])

			expect(yield* revertHandler(node)(snapId)).toBe(true)

			expect(yield* node.txPool.getPendingHashes()).toEqual([])
			expect(yield* node.txPool.getPendingTransactions()).toEqual([])
			expect(yield* isMissing(node.txPool.getTransaction(hash))).toBe(true)
			expect(yield* recipientBalance(node)).toBe(0n)
			expect(yield* node.blockchain.getHead()).toEqual(base)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("returns a mined transfer to pending when it was pending at the snapshot, then mines it once", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const { hash } = yield* transfer(node, ONE_ETH)
			const pendingTx = { ...(yield* node.txPool.getTransaction(hash)) }
			const snapId = yield* snapshotHandler(node)()
			const revertedBlock = yield* mineOne(node)
			expect(yield* node.txPool.getPendingHashes()).toEqual([])

			expect(yield* revertHandler(node)(snapId)).toBe(true)

			expect(yield* node.txPool.getPendingHashes()).toEqual([hash])
			expect(yield* node.txPool.getTransaction(hash)).toEqual(pendingTx)
			expect(yield* isMissing(node.txPool.getReceipt(hash))).toBe(true)

			const reminedBlock = yield* mineOne(node)
			const receipt = yield* node.txPool.getReceipt(hash)
			expect(reminedBlock.number).toBe(revertedBlock.number)
			expect(receipt.blockNumber).toBe(reminedBlock.number)
			expect(receipt.blockHash).toBe(reminedBlock.hash)
			expect(yield* node.txPool.getPendingHashes()).toEqual([])
			expect(yield* recipientBalance(node)).toBe(ONE_ETH)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("restores the exact pending set after later drops and additions", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const preserved = yield* transfer(node, ONE_ETH, 0)
			const snapId = yield* snapshotHandler(node)()
			yield* node.txPool.dropTransaction(preserved.hash)
			const later = yield* transfer(node, 2n * ONE_ETH, 1)
			expect(yield* node.txPool.getPendingHashes()).toEqual([later.hash])

			expect(yield* revertHandler(node)(snapId)).toBe(true)

			expect(yield* node.txPool.getPendingHashes()).toEqual([preserved.hash])
			const pending = yield* node.txPool.getPendingTransactions()
			expect(pending.map((tx) => tx.hash)).toEqual([preserved.hash])
			expect(yield* isMissing(node.txPool.getTransaction(later.hash))).toBe(true)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("keeps blocks, transactions and receipts mined before the snapshot", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const kept = yield* transfer(node, ONE_ETH, 0)
			const keptBlock = yield* mineOne(node)
			const keptTx = { ...(yield* node.txPool.getTransaction(kept.hash)) }
			const keptReceipt = { ...(yield* node.txPool.getReceipt(kept.hash)) }

			const snapId = yield* snapshotHandler(node)()
			const reverted = yield* transfer(node, 2n * ONE_ETH, 1)
			yield* mineOne(node)

			expect(yield* revertHandler(node)(snapId)).toBe(true)

			expect(yield* node.blockchain.getHead()).toEqual(keptBlock)
			expect(yield* node.blockchain.getBlockByNumber(keptBlock.number)).toEqual(keptBlock)
			expect(yield* node.txPool.getTransaction(kept.hash)).toEqual(keptTx)
			expect(yield* node.txPool.getReceipt(kept.hash)).toEqual(keptReceipt)
			expect(yield* isMissing(node.txPool.getReceipt(reverted.hash))).toBe(true)
			expect(yield* recipientBalance(node)).toBe(ONE_ETH)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reverts directly to an older snapshot and invalidates the newer one", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const base = yield* node.blockchain.getHead()
			const older = yield* snapshotHandler(node)()
			const first = yield* transfer(node, ONE_ETH, 0)
			yield* mineOne(node)
			const newer = yield* snapshotHandler(node)()
			const second = yield* transfer(node, 2n * ONE_ETH, 1)
			yield* mineOne(node)

			expect(yield* revertHandler(node)(older)).toBe(true)

			// An invalidated snapshot may return false or fail. It must not succeed.
			const newerResult = yield* Effect.orElseSucceed(revertHandler(node)(newer), () => false)
			expect(newerResult).toBe(false)
			expect(yield* node.blockchain.getHead()).toEqual(base)
			expect(yield* isMissing(node.txPool.getTransaction(first.hash))).toBe(true)
			expect(yield* isMissing(node.txPool.getTransaction(second.hash))).toBe(true)
			expect(yield* recipientBalance(node)).toBe(0n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("unwinds nested snapshots one layer at a time", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const base = yield* node.blockchain.getHead()
			const outer = yield* snapshotHandler(node)()
			const mined = yield* transfer(node, ONE_ETH, 0)
			const minedBlock = yield* mineOne(node)
			const inner = yield* snapshotHandler(node)()
			const pending = yield* transfer(node, 2n * ONE_ETH, 1)

			expect(yield* revertHandler(node)(inner)).toBe(true)
			expect(yield* node.blockchain.getHead()).toEqual(minedBlock)
			expect((yield* node.txPool.getReceipt(mined.hash)).blockHash).toBe(minedBlock.hash)
			expect(yield* isMissing(node.txPool.getTransaction(pending.hash))).toBe(true)
			expect(yield* recipientBalance(node)).toBe(ONE_ETH)

			expect(yield* revertHandler(node)(outer)).toBe(true)
			expect(yield* node.blockchain.getHead()).toEqual(base)
			expect(yield* isMissing(node.txPool.getReceipt(mined.hash))).toBe(true)
			expect(yield* node.txPool.getPendingHashes()).toEqual([])
			expect(yield* recipientBalance(node)).toBe(0n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("makes a shorter replacement chain canonical after reverting a longer one", () =>
		Effect.gen(function* () {
			const node = yield* manualNode
			const base = yield* node.blockchain.getHead()
			const snapId = yield* snapshotHandler(node)()
			const original = yield* transfer(node, ONE_ETH, 0)
			const revertedBlocks = yield* node.mining.mine(3)

			expect(yield* revertHandler(node)(snapId)).toBe(true)
			// A different sender guarantees a different transaction hash.
			const replacement = yield* transfer(node, 2n * ONE_ETH, 1)
			const replacementBlock = yield* mineOne(node)

			expect(replacementBlock.number).toBe(base.number + 1n)
			expect(replacementBlock.parentHash).toBe(base.hash)
			expect(yield* node.blockchain.getHead()).toEqual(replacementBlock)
			expect(yield* node.blockchain.getBlockByNumber(replacementBlock.number)).toEqual(replacementBlock)
			expect(yield* node.blockchain.getBlock(replacementBlock.hash)).toEqual(replacementBlock)
			for (const block of revertedBlocks.slice(1)) {
				expect(yield* isMissing(node.blockchain.getBlockByNumber(block.number))).toBe(true)
				expect(yield* isMissing(node.blockchain.getBlock(block.hash))).toBe(true)
			}
			expect((yield* node.txPool.getReceipt(replacement.hash)).blockHash).toBe(replacementBlock.hash)
			expect(yield* isMissing(node.txPool.getReceipt(original.hash))).toBe(true)
			expect(yield* recipientBalance(node)).toBe(2n * ONE_ETH)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
