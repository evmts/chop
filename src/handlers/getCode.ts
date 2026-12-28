import { Effect } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import type { TevmNodeShape } from "../node/index.js"
import type { UnknownBlockError } from "./errors.js"
import { type BlockRef, stateAt } from "./stateAt.js"

/** Parameters for getCodeHandler. */
export interface GetCodeParams {
	/** 0x-prefixed hex address. */
	readonly address: string
	/** Block whose final state to read. Defaults to the current state. */
	readonly block?: BlockRef
}

/**
 * Handler for eth_getCode.
 * Returns the bytecode deployed at the given address.
 * Returns empty Uint8Array for EOAs and non-existent accounts.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns the bytecode.
 */
export const getCodeHandler =
	(node: TevmNodeShape) =>
	(params: GetCodeParams): Effect.Effect<Uint8Array, UnknownBlockError> =>
		Effect.gen(function* () {
			const addrBytes = hexToBytes(params.address)
			const { state } = yield* stateAt(node, params.block)
			const account = yield* state.getAccount(addrBytes)
			return account.code
		})
