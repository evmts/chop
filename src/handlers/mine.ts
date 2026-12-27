// Mining handlers — business logic for mining, auto-mine, and interval mining.

import type { Effect } from "effect"
import type { Block } from "../blockchain/block-store.js"
import type { TevmNodeShape } from "../node/index.js"
import { type BlockBuildOptions, blockOptions } from "../node/mining.js"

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
 * Use pending node settings by default. Explicit build options leave those settings pending.
 */
export const mineHandler =
	(node: TevmNodeShape) =>
	(params: MineParams = {}): Effect.Effect<MineResult> =>
		params.options === undefined
			? mineConfiguredBlocks(node, params.blockCount)
			: node.mining.mine(params.blockCount ?? 1, params.options)

export const configuredBlockOptions = (node: TevmNodeShape) => blockOptions(node.nodeConfig)

/** Share override handling across manual, automatic and interval mining. */
export const mineConfiguredBlocks = (node: TevmNodeShape, blockCount = 1, captured?: BlockBuildOptions) =>
	node.mining.mine(blockCount, captured, node.nodeConfig)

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
