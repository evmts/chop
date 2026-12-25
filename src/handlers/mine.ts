// Mining handlers — business logic for mining, auto-mine, and interval mining.

import { Effect, Ref } from "effect"
import type { Block } from "../blockchain/block-store.js"
import type { TevmNodeShape } from "../node/index.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for mineHandler. */
export interface MineParams {
	/** Number of blocks to mine. Defaults to 1. */
	readonly blockCount?: number
}

/** Result of a mine operation. */
export type MineResult = readonly Block[]

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * Handler for anvil_mine / evm_mine.
 * Mines one or more blocks using the MiningService, applying the block overrides
 * held in nodeConfig (base fee, gas limit, timestamp, time offset, interval).
 * The next-block base fee and timestamp are one-shot: they are cleared after mining.
 */
export const mineHandler =
	(node: TevmNodeShape) =>
	(params: MineParams = {}): Effect.Effect<MineResult> =>
		Effect.gen(function* () {
			const baseFeePerGas = yield* Ref.get(node.nodeConfig.nextBlockBaseFeePerGas)
			const gasLimit = yield* Ref.get(node.nodeConfig.blockGasLimit)
			const nextBlockTimestamp = yield* Ref.get(node.nodeConfig.nextBlockTimestamp)
			const timeOffset = yield* Ref.get(node.nodeConfig.timeOffset)
			const blockTimestampInterval = yield* Ref.get(node.nodeConfig.blockTimestampInterval)

			const blocks = yield* node.mining.mine(params.blockCount ?? 1, {
				...(baseFeePerGas !== undefined ? { baseFeePerGas } : {}),
				...(gasLimit !== undefined ? { gasLimit } : {}),
				...(nextBlockTimestamp !== undefined ? { nextBlockTimestamp } : {}),
				...(timeOffset !== 0n ? { timeOffset } : {}),
				...(blockTimestampInterval !== undefined ? { blockTimestampInterval } : {}),
			})

			// Consume one-shot overrides
			if (baseFeePerGas !== undefined) {
				yield* Ref.set(node.nodeConfig.nextBlockBaseFeePerGas, undefined)
			}
			if (nextBlockTimestamp !== undefined) {
				yield* Ref.set(node.nodeConfig.nextBlockTimestamp, undefined)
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
