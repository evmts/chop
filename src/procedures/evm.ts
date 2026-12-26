import { unsigned } from "../evm/conversions.js"
import { booleanParam } from "./params.js"
// EVM-specific JSON-RPC procedures (evm_* methods).

import { Effect, Ref } from "effect"
import { mineHandler, setAutomineHandler, setIntervalMiningHandler } from "../handlers/mine.js"
import { revertHandler, snapshotHandler } from "../handlers/snapshot.js"
import type { TevmNodeShape } from "../node/index.js"
import { InvalidParamsError, wrapErrors } from "./errors.js"
import { type Procedure, bigintToHex } from "./eth.js"

// ---------------------------------------------------------------------------
// Procedures
// ---------------------------------------------------------------------------

/**
 * evm_mine → mine one block.
 * Params: [timestamp?]
 * Returns: "0x0" on success (matches Anvil).
 */
export const evmMine =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const options = params[0] === undefined ? {} : { nextBlockTimestamp: unsigned(params[0]) }
				yield* mineHandler(node)({ options })
				return "0x0"
			}),
		)

/**
 * evm_setAutomine → toggle auto-mine mode.
 * Params: [enabled: boolean]
 * Returns: true on success.
 */
export const evmSetAutomine =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const enabled = booleanParam(params[0])
				yield* setAutomineHandler(node)(enabled)
				return true
			}),
		)

/**
 * evm_setIntervalMining → set interval mining.
 * Params: [intervalMs: number]
 * Returns: true on success.
 */
export const evmSetIntervalMining =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const intervalMs = Number(unsigned(params[0]))
				if (intervalMs > 2_147_483_647) throw new InvalidParamsError({ message: "Interval too large" })
				yield* setIntervalMiningHandler(node)(intervalMs)
				return true
			}),
		)

/**
 * evm_snapshot → take a snapshot of the current state.
 * Params: [] (none)
 * Returns: hex snapshot ID (e.g. "0x1").
 */
export const evmSnapshot =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		wrapErrors(
			Effect.gen(function* () {
				const id = yield* snapshotHandler(node)()
				return bigintToHex(BigInt(id))
			}),
		)

/**
 * evm_revert → revert state to a previous snapshot.
 * Params: [snapshotId: hex string]
 * Returns: true on success.
 */
export const evmRevert =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const snapshotId = Number(unsigned(params[0]))
				if (!Number.isSafeInteger(snapshotId)) throw new InvalidParamsError({ message: "Invalid snapshot ID" })
				const result = yield* revertHandler(node)(snapshotId)
				return result
			}),
		)

// ---------------------------------------------------------------------------
// Time manipulation
// ---------------------------------------------------------------------------

/**
 * evm_increaseTime → advance block timestamp by N seconds.
 * Params: [seconds: hex string or number]
 * Returns: hex string of total time offset.
 */
export const evmIncreaseTime =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const seconds = unsigned(params[0])
				const current = yield* Ref.get(node.nodeConfig.timeOffset)
				const newOffset = current + seconds
				yield* Ref.set(node.nodeConfig.timeOffset, newOffset)
				return bigintToHex(newOffset)
			}),
		)

/**
 * evm_setNextBlockTimestamp → set exact timestamp for next mined block.
 * Params: [timestamp: hex string or number]
 * Returns: hex string of the set timestamp.
 */
export const evmSetNextBlockTimestamp =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const timestamp = unsigned(params[0])
				const parent = yield* node.blockchain.getHead()
				if (timestamp <= parent.timestamp) throw new InvalidParamsError({ message: "Timestamp must increase" })
				yield* Ref.set(node.nodeConfig.nextBlockTimestamp, timestamp)
				return bigintToHex(timestamp)
			}),
		)
