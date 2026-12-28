import { Effect } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import type { TevmNodeShape } from "../node/index.js"
import type { UnknownBlockError } from "./errors.js"
import { type BlockRef, stateAt } from "./stateAt.js"

/** Parameters for getBalanceHandler. */
export interface GetBalanceParams {
	/** 0x-prefixed hex address. */
	readonly address: string
	/** Block whose final state to read. Defaults to the current state. */
	readonly block?: BlockRef
}

/**
 * Handler for eth_getBalance.
 * Returns the balance of the account at the given address.
 * Returns 0n for non-existent accounts.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns the balance as bigint.
 */
export const getBalanceHandler =
	(node: TevmNodeShape) =>
	(params: GetBalanceParams): Effect.Effect<bigint, UnknownBlockError> =>
		Effect.gen(function* () {
			const addrBytes = hexToBytes(params.address)
			const { state } = yield* stateAt(node, params.block)
			const account = yield* state.getAccount(addrBytes)
			return account.balance
		})
