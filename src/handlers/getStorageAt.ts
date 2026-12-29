import { Effect } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import type { TevmNodeShape } from "../node/index.js"
import type { UnknownBlockError } from "./errors.js"
import { type BlockRef, stateAt } from "./stateAt.js"

/** Parameters for getStorageAtHandler. */
export interface GetStorageAtParams {
	/** 0x-prefixed hex address. */
	readonly address: string
	/** 0x-prefixed hex storage slot (32 bytes). */
	readonly slot: string
	/** Block whose final state to read. Defaults to the current state. */
	readonly block?: BlockRef
}

/**
 * Handler for eth_getStorageAt.
 * Returns the value at the given storage slot for the given address.
 * Returns 0n for unset slots and non-existent accounts.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns the storage value as bigint.
 */
export const getStorageAtHandler =
	(node: TevmNodeShape) =>
	(params: GetStorageAtParams): Effect.Effect<bigint, UnknownBlockError> =>
		Effect.gen(function* () {
			const addrBytes = hexToBytes(params.address)
			const slotBytes = hexToBytes(params.slot)
			const { state } = yield* stateAt(node, params.block)
			return yield* state.getStorage(addrBytes, slotBytes)
		})
