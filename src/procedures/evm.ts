// EVM-specific JSON-RPC procedures (evm_* methods).

import { Effect, Ref } from "effect"
import { mineConfiguredBlocks, setAutomineHandler, setIntervalMiningHandler } from "../handlers/mine.js"
import { revertHandler, snapshotHandler } from "../handlers/snapshot.js"
import type { TevmNodeShape } from "../node/index.js"
import { InvalidParamsError, wholeNumber, wrapErrors } from "./errors.js"
import { bigintToHex, type Procedure } from "./eth.js"

// ---------------------------------------------------------------------------
// Procedures
// ---------------------------------------------------------------------------

/** Every block must be later than its parent, so an earlier time could never apply. */
const setNextTimestamp = (node: TevmNodeShape, value: unknown) =>
	Effect.gen(function* () {
		const timestamp = yield* wholeNumber(value, "timestamp")
		const head = yield* node.blockchain.getHead().pipe(Effect.orDie)
		if (timestamp <= head.timestamp) {
			return yield* Effect.fail(
				new InvalidParamsError({
					message: `Timestamp ${timestamp} is not later than the latest block's timestamp ${head.timestamp}`,
				}),
			)
		}
		yield* Ref.set(node.nodeConfig.nextBlockTimestamp, timestamp)
		return timestamp
	})

/**
 * evm_mine → mine one block, or several.
 * Params: [timestamp?: number or hex] or [{ timestamp?, blocks? }]. The first block gets the timestamp.
 * Returns: "0x0" on success (matches Anvil).
 */
export const evmMine =
	(node: TevmNodeShape): Procedure =>
	([value]) =>
		wrapErrors(
			Effect.gen(function* () {
				const { timestamp, blocks = 1 } = (
					typeof value === "object" && value !== null ? value : { timestamp: value }
				) as {
					timestamp?: unknown
					blocks?: unknown
				}
				const count = Number(yield* wholeNumber(blocks, "blocks"))
				if (timestamp != null) yield* setNextTimestamp(node, timestamp)
				yield* mineConfiguredBlocks(node, count)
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
				const enabled = Boolean(params[0])
				yield* setAutomineHandler(node)(enabled)
				return "true"
			}),
		)

/**
 * evm_setIntervalMining → set interval mining.
 * Params: [intervalMs: number]
 * Returns: true on success.
 */
export const evmSetIntervalMining =
	(node: TevmNodeShape): Procedure =>
	(params) => {
		const raw = params[0]
		const intervalMs = typeof raw === "string" && /^(?:[0-9]+|0x[0-9a-f]+)$/i.test(raw) ? Number(raw) : raw
		// Larger delays overflow the platform timer and would mine almost continuously.
		if (
			typeof intervalMs !== "number" ||
			!Number.isInteger(intervalMs) ||
			intervalMs < 0 ||
			intervalMs > 2_147_483_647
		) {
			return Effect.fail(
				new InvalidParamsError({ message: "Expected a mining interval of 0 to 2147483647 milliseconds" }),
			)
		}
		return wrapErrors(setIntervalMiningHandler(node)(intervalMs).pipe(Effect.as("true")))
	}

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
				const snapshotId = Number(params[0] as string)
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
				const seconds = yield* wholeNumber(params[0], "seconds")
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
				return bigintToHex(yield* setNextTimestamp(node, params[0]))
			}),
		)
