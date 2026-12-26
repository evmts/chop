// Mining handlers — business logic for mining, auto-mine, and interval mining.

import { Effect, Ref } from "effect"
import type { Block } from "../blockchain/block-store.js"
import type { TevmNodeShape } from "../node/index.js"
import type { BlockBuildOptions } from "../node/mining.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for mineHandler. */
export interface MineParams {
	/** Number of blocks to mine. Defaults to 1. */
	readonly blockCount?: number
	/** Options for overriding block properties from nodeConfig. */
	readonly options?: BlockBuildOptions
}

/** Result of a mine operation. */
export type MineResult = readonly Block[]

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * Handler for anvil_mine / evm_mine.
 * Mines one or more blocks using the MiningService.
 */
export const mineHandler =
	(node: TevmNodeShape) =>
	(params: MineParams = {}): Effect.Effect<MineResult> =>
		node.mining.mine(params.blockCount ?? 1, params.options)

/** Capture the settings used to price and build the next block. */
export const configuredBlockOptions = (node: TevmNodeShape): Effect.Effect<BlockBuildOptions> =>
	Effect.gen(function* () {
		const config = node.nodeConfig
		const baseFeePerGas = yield* Ref.get(config.nextBlockBaseFeePerGas)
		const gasLimit = yield* Ref.get(config.blockGasLimit)
		const nextBlockTimestamp = yield* Ref.get(config.nextBlockTimestamp)
		const timeOffset = yield* Ref.get(config.timeOffset)
		const blockTimestampInterval = yield* Ref.get(config.blockTimestampInterval)
		return {
			...(baseFeePerGas !== undefined ? { baseFeePerGas } : {}),
			...(gasLimit !== undefined ? { gasLimit } : {}),
			...(nextBlockTimestamp !== undefined ? { nextBlockTimestamp } : {}),
			...(timeOffset !== 0n ? { timeOffset } : {}),
			...(blockTimestampInterval !== undefined ? { blockTimestampInterval } : {}),
		}
	})

/** Share override handling across manual and automatic mining. */
export const mineConfiguredBlocks = (node: TevmNodeShape, blockCount = 1, captured?: BlockBuildOptions) =>
	Effect.gen(function* () {
		const options = captured ?? (yield* configuredBlockOptions(node))
		const blocks = yield* mineHandler(node)({ blockCount, options })
		if (blocks.length > 0) {
			const config = node.nodeConfig
			yield* Ref.update(config.nextBlockBaseFeePerGas, (fee) => (fee === options.baseFeePerGas ? undefined : fee))
			yield* Ref.update(config.nextBlockTimestamp, (time) => (time === options.nextBlockTimestamp ? undefined : time))
		}
		return blocks
	})

/**
 * Handler for evm_setAutomine.
 * Enables or disables auto-mine mode.
 */
export const setAutomineHandler =
	(node: TevmNodeShape) =>
	(enabled: boolean): Effect.Effect<void> =>
		node.mining.setAutomine(enabled)

/**
 * Handler for evm_setIntervalMining.
 * Sets the interval (in ms) for automatic mining.
 * 0 disables interval mining (switches to manual).
 */
export const setIntervalMiningHandler =
	(node: TevmNodeShape) =>
	(intervalMs: number): Effect.Effect<void> =>
		node.mining.setIntervalMining(intervalMs)
