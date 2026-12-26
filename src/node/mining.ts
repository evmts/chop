import { hashString } from "@tevm/voltaire/Keccak256"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import { ConversionError } from "../evm/errors.js"
import { logsBloom } from "./bloom.js"
import type { TevmNodeShape } from "./index.js"
import { effectivePrice, simulate } from "./transaction.js"
// MiningService — manages mining modes (auto/manual/interval) and block building.
// Uses Context.Tag + Layer pattern matching other services.

import { Context, Effect, Exit, Layer, Ref } from "effect"
import type { Block } from "../blockchain/block-store.js"
import { BlockchainService } from "../blockchain/blockchain.js"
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
}

/** Shape of the MiningService API. */
export interface MiningServiceApi {
	readonly close: () => Effect.Effect<void>
	/** Get the current mining mode. */
	readonly getMode: () => Effect.Effect<MiningMode>
	/** Enable or disable auto-mine. When disabled, switches to manual mode. */
	readonly setAutomine: (enabled: boolean) => Effect.Effect<void>
	/** Set interval mining. If ms > 0, switches to interval mode. If ms === 0, switches to manual. */
	readonly setIntervalMining: (intervalMs: number) => Effect.Effect<void>
	/** Get the current interval in ms (0 if not in interval mode). */
	readonly getInterval: () => Effect.Effect<number>
	/** Mine one or more blocks. Returns the created blocks. */
	readonly mine: (blockCount?: number, options?: BlockBuildOptions) => Effect.Effect<readonly Block[]>
}

// ---------------------------------------------------------------------------
// Service tag
// ---------------------------------------------------------------------------

/** Context tag for MiningService. */
export class MiningService extends Context.Tag("Mining")<MiningService, MiningServiceApi>() {}

// ---------------------------------------------------------------------------
// Block builder — sorts txs by fee, accumulates gas, creates block + receipts
// ---------------------------------------------------------------------------

/** Compute block timestamp based on options and parent. */
const computeTimestamp = (parent: Block, options: BlockBuildOptions, isFirstBlock: boolean): bigint => {
	// 1. Exact timestamp override (one-shot, first block only)
	if (isFirstBlock && options.nextBlockTimestamp !== undefined) {
		if (options.nextBlockTimestamp <= parent.timestamp)
			throw new ConversionError({ message: "Timestamp must increase" })
		return options.nextBlockTimestamp
	}

	// 2. Fixed interval between blocks
	if (options.blockTimestampInterval !== undefined) {
		if (options.blockTimestampInterval <= 0n) throw new ConversionError({ message: "Interval must be positive" })
		return parent.timestamp + options.blockTimestampInterval
	}

	// 3. Wall-clock time + offset
	const wallClock = BigInt(Math.floor(Date.now() / 1000))
	const offset = options.timeOffset ?? 0n
	const adjusted = wallClock + offset
	// Ensure timestamp is strictly increasing
	return adjusted > parent.timestamp ? adjusted : parent.timestamp + 1n
}

type MiningContext = Pick<TevmNodeShape, "evm" | "hostAdapter" | "releaseSpec" | "nodeConfig" | "exclusive">

/** Only the lowest remaining nonce of each sender competes on price. */
const select = (pending: readonly PoolTransaction[], limit: bigint, base: bigint, node?: MiningContext) =>
	Effect.gen(function* () {
		const queues = new Map<string, PoolTransaction[]>()
		for (const tx of pending) {
			const queue = queues.get(tx.from) ?? []
			queue.push(tx)
			queues.set(tx.from, queue)
		}
		for (const queue of queues.values()) queue.sort((a, b) => Number(a.nonce - b.nonce))
		const floor = node ? yield* Ref.get(node.nodeConfig.minGasPrice) : 0n
		const includedTxs: PoolTransaction[] = []
		let gasUsed = 0n
		while (queues.size) {
			// No transaction can fit once the remaining gas is below the base intrinsic charge.
			if (node && limit - gasUsed < 21_000n) break
			const [tx] = Array.from(queues.values(), (queue) => queue[0]!).sort((a, b) =>
				Number(effectivePrice(b, base) - effectivePrice(a, base)),
			)
			if (!tx) break
			const queue = queues.get(tx.from)!
			queues.delete(tx.from)
			queue.shift()
			let executed = tx
			if (node) {
				const account = yield* node.hostAdapter.getAccount(hexToBytes(tx.from))
				const price = effectivePrice(tx, base)
				if (
					account.nonce !== tx.nonce ||
					price < base ||
					price < floor ||
					account.balance < tx.value + tx.gas * (tx.maxFeePerGas ?? price)
				)
					continue
				const result = yield* simulate(node, { ...tx, gasPrice: price, effectiveGasPrice: price })
				if (gasUsed + result.gasUsed > limit) continue
				yield* result.commit
				executed = result.executed
			}
			const gas = executed.gasUsed ?? executed.gas
			if (gasUsed + gas > limit) continue
			gasUsed += gas
			includedTxs.push(executed)
			if (queue.length) queues.set(tx.from, queue)
		}
		return { includedTxs, gasUsed }
	})

export const makeMining = (
	blockchain: TevmNodeShape["blockchain"],
	txPool: TevmNodeShape["txPool"],
	node?: MiningContext,
): MiningServiceApi => {
	let mode: MiningMode = "auto"
	let interval = 0
	let timer: ReturnType<typeof setTimeout> | undefined
	let generation = 0
	const exclusive = node?.exclusive ?? (<A, E>(op: Effect.Effect<A, E>) => op)

	const mineOne = (options: BlockBuildOptions, first: boolean) =>
		Effect.gen(function* () {
			const parent = yield* blockchain.getHead().pipe(Effect.orDie)
			const cfg = node?.nodeConfig
			const next = options.nextBlockTimestamp ?? (cfg && (yield* Ref.get(cfg.nextBlockTimestamp)))
			const spacing = options.blockTimestampInterval ?? (cfg && (yield* Ref.get(cfg.blockTimestampInterval)))
			const timeOffset = options.timeOffset ?? (cfg ? yield* Ref.get(cfg.timeOffset) : 0n)
			const timestamp = computeTimestamp(
				parent,
				{
					timeOffset,
					...(next !== undefined ? { nextBlockTimestamp: next } : {}),
					...(spacing !== undefined ? { blockTimestampInterval: spacing } : {}),
				},
				first,
			)
			const base = first ? (options.baseFeePerGas ?? (cfg && (yield* Ref.get(cfg.nextBlockBaseFeePerGas)))) : undefined
			const baseFeePerGas = base ?? parent.baseFeePerGas
			const gasLimit = options.gasLimit ?? (cfg && (yield* Ref.get(cfg.blockGasLimit))) ?? parent.gasLimit
			const miner = cfg ? yield* Ref.get(cfg.coinbase) : `0x${"00".repeat(20)}`
			const pending = yield* txPool.getPendingTransactions()
			const blockNumber = parent.number + 1n
			const build = Effect.gen(function* () {
				const { includedTxs, gasUsed } = yield* select(pending, gasLimit, baseFeePerGas, node)
				const transactionHashes = includedTxs.map((tx) => tx.hash)
				const header = {
					parentHash: parent.hash,
					number: blockNumber,
					timestamp,
					gasLimit,
					gasUsed,
					baseFeePerGas,
					miner,
					transactionHashes,
					logsBloom: logsBloom(includedTxs.flatMap((tx) => tx.logs ?? [])),
				}
				const hash = bytesToHex(
					hashString(JSON.stringify(header, (_, v) => (typeof v === "bigint" ? v.toString() : v))),
				)
				const block: Block = { ...header, hash }
				yield* blockchain.putBlock(block)
				let txIndex = 0
				let cumulativeGas = 0n
				let logIndex = 0 // block-wide, not per transaction
				for (const tx of includedTxs) {
					const txGas = tx.gasUsed ?? tx.gas
					cumulativeGas += txGas

					yield* txPool
						.markMined(tx.hash, block.hash, blockNumber, txIndex, tx)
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

				if (cfg && first) {
					yield* Ref.set(cfg.nextBlockBaseFeePerGas, undefined)
					yield* Ref.set(cfg.nextBlockTimestamp, undefined)
				}
				return block
			})
			if (!node || !pending.length) return yield* build
			// A cold fork read may fail after earlier transactions in this block have executed.
			return yield* Effect.acquireUseRelease(
				node.hostAdapter.snapshot(),
				() => build,
				(snap, exit) =>
					(Exit.isSuccess(exit) ? node.hostAdapter.commit(snap) : node.hostAdapter.restore(snap)).pipe(Effect.orDie),
			)
		})

	const mine: MiningServiceApi["mine"] = (count = 1, options = {}) =>
		exclusive(
			Effect.gen(function* () {
				const blocks: Block[] = []
				for (let i = 0; i < count; i++) blocks.push(yield* mineOne(options, i === 0))
				return blocks
			}),
		)

	const configure = (next: MiningMode, ms = 0) =>
		exclusive(
			Effect.sync(() => {
				clearTimeout(timer)
				mode = next
				interval = ms
				const token = ++generation
				if (next !== "interval") return
				const schedule = () => {
					if (generation !== token) return
					timer = setTimeout(() => {
						const tick = exclusive(
							Effect.suspend(() => (generation === token ? mine().pipe(Effect.asVoid) : Effect.void)),
						)
						void Effect.runPromiseExit(tick).then(schedule)
					}, ms)
					timer.unref?.()
				}
				schedule()
			}),
		)

	return {
		mine,
		getMode: () => Effect.sync(() => mode),
		getInterval: () => Effect.sync(() => interval),
		setAutomine: (enabled) => configure(enabled ? "auto" : "manual"),
		setIntervalMining: (ms) => (ms > 0 ? configure("interval", ms) : configure("manual")),
		close: () => configure("manual"),
	}
}

export const MiningServiceLive = Layer.scoped(
	MiningService,
	Effect.gen(function* () {
		const mining = makeMining(yield* BlockchainService, yield* TxPoolService)
		yield* Effect.addFinalizer(() => mining.close())
		return mining
	}),
)
