import { Effect } from "effect"
import { hexToBytes, slotToBytes32 } from "../evm/conversions.js"
import type { TevmNodeShape } from "../node/index.js"

/** Parameters for getStorageAtHandler. */
export interface GetStorageAtParams {
	/** 0x-prefixed hex address. */
	readonly address: string
	/** Storage slot: 0x-prefixed hex of up to 32 bytes, or a decimal number. */
	readonly slot: string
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
	(params: GetStorageAtParams): Effect.Effect<bigint> =>
		Effect.gen(function* () {
			const addrBytes = hexToBytes(params.address)
			const slotBytes = slotToBytes32(params.slot)
			return yield* node.hostAdapter.getStorage(addrBytes, slotBytes)
		})
