// MiningService — manages mining modes (auto/manual/interval) and block building.
// Uses Context.Tag + Layer pattern matching other services.

import { Context, Effect, FiberHandle, Layer, Option, Ref, SortedMap } from "effect"
import type { Block } from "../blockchain/block-store.js"
import { BlockchainService } from "../blockchain/blockchain.js"
import { HostAdapterService } from "../evm/host-adapter.js"
import type { NodeConfig } from "./node-config.js"
import type { StateLock } from "./state-lock.js"
import type { PoolTransaction, TransactionReceipt } from "./tx-pool.js"
import { TxPoolService } from "./tx-pool.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Mining mode: auto (mine after each tx), manual (explicit mine), or interval (periodic). */
export type MiningMode = "auto" | "manual" | "interval"

/** Options passed to mine() for overriding block properties from nodeConfig. */
export interface BlockBuildOptions {
	/** Override the base fee per gas for mined blocks. Consumed after first block. */
	readonly baseFeePerGas?: bigint
	/** Override the gas limit for mined blocks. Persists across all mined blocks. */
	readonly gasLimit?: bigint
	/** Exact timestamp override (one-shot — used for first block only). */
	readonly nextBlockTimestamp?: bigint
	/** Time offset in seconds, added to wall-clock time. */
	readonly timeOffset?: bigint
	/** Fixed seconds between blocks (overrides wall-clock spacing). */
	readonly blockTimestampInterval?: bigint
	/** Block producer address. Defaults to the parent's. */
	readonly coinbase?: string
	/**
	 * Clock reading in seconds, taken when the settings were captured. A transaction runs before
	 * its block is built, so both must use one reading to agree on the timestamp.
	 */
	readonly wallClock?: bigint
}

/** Shape of the MiningService API. */
export interface MiningServiceApi {
	/** Get the current mining mode. */
	readonly getMode: () => Effect.Effect<MiningMode>
	/** Enable or disable auto-mine. When disabled, switches to manual mode. */
	readonly setAutomine: (enabled: boolean) => Effect.Effect<void>
	/** Set interval mining. If ms > 0, switches to interval mode. If ms === 0, switches to manual. */
	readonly setIntervalMining: (intervalMs: number, config?: NodeConfig, lock?: StateLock) => Effect.Effect<void>
	/** Get the current interval in ms (0 if not in interval mode). */
	readonly getInterval: () => Effect.Effect<number>
	/** Mine one or more blocks. Returns the created blocks. */
	readonly mine: (
		blockCount?: number,
		options?: BlockBuildOptions,
		config?: NodeConfig,
	) => Effect.Effect<readonly Block[]>
}

// ---------------------------------------------------------------------------
// Service tag
// ---------------------------------------------------------------------------

/** Context tag for MiningService. */
export class MiningService extends Context.Tag("Mining")<MiningService, MiningServiceApi>() {}

// ---------------------------------------------------------------------------
// Block builder — sorts txs by fee, accumulates gas, creates block + receipts
// ---------------------------------------------------------------------------

/** Capture the settings used to price and build the next block. */
export const blockOptions = (config: NodeConfig): Effect.Effect<BlockBuildOptions> =>
	Effect.gen(function* () {
		const baseFeePerGas = yield* Ref.get(config.nextBlockBaseFeePerGas)
		const gasLimit = yield* Ref.get(config.blockGasLimit)
		const nextBlockTimestamp = yield* Ref.get(config.nextBlockTimestamp)
		const timeOffset = yield* Ref.get(config.timeOffset)
		const blockTimestampInterval = yield* Ref.get(config.blockTimestampInterval)
		const coinbase = yield* Ref.get(config.coinbase)
		return {
			coinbase,
			wallClock: BigInt(Math.floor(Date.now() / 1000)),
			...(baseFeePerGas !== undefined ? { baseFeePerGas } : {}),
			...(gasLimit !== undefined ? { gasLimit } : {}),
			...(nextBlockTimestamp !== undefined ? { nextBlockTimestamp } : {}),
			...(timeOffset !== 0n ? { timeOffset } : {}),
			...(blockTimestampInterval !== undefined ? { blockTimestampInterval } : {}),
		}
	})

/** Compute block timestamp based on options and parent. */
const computeTimestamp = (parent: Block, options: BlockBuildOptions, isFirstBlock: boolean): bigint => {
	// 1. Exact timestamp override (one-shot, first block only)
	if (isFirstBlock && options.nextBlockTimestamp !== undefined) {
		return options.nextBlockTimestamp
	}

	// 2. Fixed interval between blocks
	if (options.blockTimestampInterval !== undefined) {
		return parent.timestamp + options.blockTimestampInterval
	}

	// 3. Wall-clock time + offset
	const wallClock = options.wallClock ?? BigInt(Math.floor(Date.now() / 1000))
	const offset = options.timeOffset ?? 0n
	const adjusted = wallClock + offset
	// Ensure timestamp is strictly increasing
	return adjusted > parent.timestamp ? adjusted : parent.timestamp + 1n
}

/** Header fields that are fixed before any transaction in the block runs. */
export type BlockHeader = Pick<Block, "number" | "timestamp" | "gasLimit" | "baseFeePerGas" | "coinbase">

/** Header of the block after `parent`. Execution and block building both use it. */
export const nextHeader = (parent: Block, options: BlockBuildOptions = {}, isFirstBlock = true): BlockHeader => {
	const coinbase = options.coinbase ?? parent.coinbase
	return {
		number: parent.number + 1n,
		timestamp: computeTimestamp(parent, options, isFirstBlock),
		gasLimit: options.gasLimit ?? parent.gasLimit,
		// The base fee override applies to one block.
		baseFeePerGas: (isFirstBlock ? options.baseFeePerGas : undefined) ?? parent.baseFeePerGas,
		...(coinbase !== undefined ? { coinbase } : {}),
	}
}

/** Use the same height-based identifier for initial and subsequently mined headers. */
export const syntheticBlockHash = (height: bigint): string => `0x${(height + 1n).toString(16).padStart(64, "0")}`

type Candidate = { readonly tx: PoolTransaction; readonly index: number }

// Rank only the next nonce of each sender. Break fee ties by original pool order,
// even when a previously blocked transaction becomes eligible mid-block.
const compareFee = (a: Candidate, b: Candidate): -1 | 0 | 1 => {
	const left = a.tx.effectiveGasPrice ?? a.tx.gasPrice
	const right = b.tx.effectiveGasPrice ?? b.tx.gasPrice
	if (left !== right) return left > right ? -1 : 1
	return a.index === b.index ? 0 : a.index < b.index ? -1 : 1
}

const selectTransactions = (pending: readonly PoolTransaction[], gasLimit: bigint) => {
	const bySender = new Map<string, Candidate[]>()
	for (const [index, tx] of pending.entries()) {
		const sender = tx.from.toLowerCase()
		const queue = bySender.get(sender)
		if (queue) queue.push({ tx, index })
		else bySender.set(sender, [{ tx, index }])
	}

	let ready = SortedMap.empty<Candidate, Candidate[]>(compareFee)
	for (const queue of bySender.values()) {
		// Pop from the end to avoid shifting the whole queue on every inclusion.
		queue.sort((a, b) => (a.tx.nonce === b.tx.nonce ? b.index - a.index : a.tx.nonce > b.tx.nonce ? -1 : 1))
		const first = queue.pop()
		if (first) ready = SortedMap.set(ready, first, queue)
	}

	let cumulativeGasUsed = 0n
	const includedTxs: PoolTransaction[] = []
	while (true) {
		const best = SortedMap.headOption(ready)
		if (Option.isNone(best)) break
		const [candidate, queue] = best.value
		ready = SortedMap.remove(ready, candidate)
		const { tx } = candidate
		const txGas = tx.gasUsed ?? tx.gas
		// If this nonce cannot fit, its successors must stay pending too.
		if (cumulativeGasUsed + txGas > gasLimit) continue
		cumulativeGasUsed += txGas
		includedTxs.push(tx)
		const next = queue.pop()
		if (next) ready = SortedMap.set(ready, next, queue)
	}
	return { includedTxs, cumulativeGasUsed }
}

/** Build a single block from pending transactions. */
const buildBlock = (
	parent: Block,
	pendingTxs: readonly PoolTransaction[],
	options: BlockBuildOptions = {},
	isFirstBlock = true,
): { block: Block; includedTxs: readonly PoolTransaction[]; cumulativeGasUsed: bigint } => {
	const header = nextHeader(parent, options, isFirstBlock)
	const { includedTxs, cumulativeGasUsed } = selectTransactions(pendingTxs, header.gasLimit)
	const block: Block = {
		...header,
		hash: syntheticBlockHash(header.number),
		parentHash: parent.hash,
		gasUsed: cumulativeGasUsed,
		transactionHashes: includedTxs.map((tx) => tx.hash),
	}

	return { block, includedTxs, cumulativeGasUsed }
}

// ---------------------------------------------------------------------------
// Layer — depends on BlockchainService + TxPoolService + HostAdapterService
// ---------------------------------------------------------------------------

/**
 * Mark of the state a block starts from. Transactions run when they are sent, so with pending ones
 * the block starts before the earliest of them. One left over from a full block cannot move the start
 * to before that block.
 */
const startOfBlock = (parent: Block, pending: readonly PoolTransaction[], current: number): number => {
	const start = pending.reduce((first, { stateBefore = current }) => Math.min(first, stateBefore), current)
	return Math.max(start, parent.parentState ?? 0)
}

/** Live layer for MiningService. Reads the state only to mark where each block starts. */
export const MiningServiceLive: Layer.Layer<
	MiningService,
	never,
	BlockchainService | TxPoolService | HostAdapterService
> = Layer.scoped(
	MiningService,
	Effect.gen(function* () {
		const blockchain = yield* BlockchainService
		const txPool = yield* TxPoolService
		const hostAdapter = yield* HostAdapterService

		const mode = yield* Ref.make<{ mode: MiningMode; interval: number }>({ mode: "auto", interval: 0 })
		const timer = yield* FiberHandle.make()
		const settings = yield* Effect.makeSemaphore(1)
		const production = yield* Effect.makeSemaphore(1)

		// Serialize manual and scheduled builds, including consuming one-shot settings.
		// Stop a timer between ticks, never halfway through publishing a block and its receipts.
		const mine: MiningServiceApi["mine"] = (blockCount = 1, captured?: BlockBuildOptions, config?: NodeConfig) =>
			Effect.gen(function* () {
				const options = captured ?? (config ? yield* blockOptions(config) : {})
				const blocks: Block[] = []

				for (let i = 0; i < blockCount; i++) {
					const parent = yield* blockchain.getHead().pipe(Effect.catchTag("GenesisError", (e) => Effect.die(e)))

					// markMined removes included transactions. Retry any overflow with a fresh gas budget.
					const pendingTxs = yield* txPool.getPendingTransactions()

					const built = buildBlock(parent, pendingTxs, options, i === 0)
					const { includedTxs } = built
					const block: Block = {
						...built.block,
						parentState: startOfBlock(parent, pendingTxs, yield* hostAdapter.mark()),
					}
					const blockNumber = block.number

					// Store block in blockchain
					yield* blockchain.putBlock(block)

					// Mark included txs as mined + create receipts
					let txIndex = 0
					let cumulativeGas = 0n
					let logIndex = 0 // block-wide, not per transaction
					for (const tx of includedTxs) {
						const txGas = tx.gasUsed ?? tx.gas
						cumulativeGas += txGas

						yield* txPool
							.markMined(tx.hash, block.hash, blockNumber, txIndex)
							.pipe(Effect.catchTag("TransactionNotFoundError", (e) => Effect.die(e)))

						const receipt: TransactionReceipt = {
							transactionHash: tx.hash,
							transactionIndex: txIndex,
							blockHash: block.hash,
							blockNumber,
							from: tx.from,
							to: tx.to ?? null,
							cumulativeGasUsed: cumulativeGas,
							gasUsed: txGas,
							contractAddress: tx.contractAddress ?? null,
							logs: (tx.logs ?? []).map((log) => ({
								...log,
								blockNumber,
								transactionHash: tx.hash,
								transactionIndex: txIndex,
								blockHash: block.hash,
								logIndex: logIndex++,
								removed: false,
							})),
							status: tx.status ?? 1,
							effectiveGasPrice: tx.effectiveGasPrice ?? tx.gasPrice,
							type: tx.type ?? 0,
						}
						yield* txPool.addReceipt(receipt)
						txIndex++
					}

					blocks.push(block)
				}

				if (config && blocks.length > 0) {
					yield* Ref.update(config.nextBlockBaseFeePerGas, (fee) => (fee === options.baseFeePerGas ? undefined : fee))
					yield* Ref.update(config.nextBlockTimestamp, (time) =>
						time === options.nextBlockTimestamp ? undefined : time,
					)
					// The clock continues from an explicit timestamp. Otherwise a jump far ahead would leave later
					// blocks one second apart, and evm_increaseTime without effect.
					const { nextBlockTimestamp, wallClock } = options
					if (nextBlockTimestamp !== undefined && wallClock !== undefined) {
						yield* Ref.set(config.timeOffset, nextBlockTimestamp - wallClock)
					}
				}
				return blocks
			}).pipe(Effect.uninterruptible, production.withPermits(1))

		const changeMode = (next: MiningMode, interval = 0, config?: NodeConfig, lock?: StateLock) =>
			Effect.gen(function* () {
				yield* FiberHandle.clear(timer)
				yield* Ref.set(mode, { mode: next, interval })
				if (next === "interval") {
					// A scheduled block waits for the change in progress, as a requested block does.
					const block = mine(1, undefined, config)
					const tick = Effect.sleep(interval).pipe(Effect.zipRight(lock ? lock.exclusive(block) : block))
					yield* FiberHandle.run(timer, Effect.interruptible(Effect.forever(tick)))
				}
			}).pipe(Effect.uninterruptible, settings.withPermits(1))

		return {
			getMode: () => Ref.get(mode).pipe(Effect.map((state) => state.mode)),
			getInterval: () => Ref.get(mode).pipe(Effect.map((state) => state.interval)),
			setAutomine: (enabled) => changeMode(enabled ? "auto" : "manual"),
			setIntervalMining: (ms, config, lock) =>
				Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647
					? changeMode("interval", ms, config, lock)
					: changeMode("manual"),
			mine,
		} satisfies MiningServiceApi
	}),
)
