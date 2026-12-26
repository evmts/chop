import { Effect } from "effect"
import type { TraceResult } from "../evm/trace-types.js"
import type { TevmNodeShape } from "../node/index.js"
import { TransactionNotFoundError } from "./errors.js"
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for traceTransactionHandler. */
export interface TraceTransactionParams {
	/** Transaction hash (0x-prefixed, 32 bytes). */
	readonly hash: string
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Handler for debug_traceTransaction.
 * Return only execution recorded during mining.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns the trace result.
 */
export const traceTransactionHandler =
	(node: TevmNodeShape) =>
	(params: TraceTransactionParams): Effect.Effect<TraceResult, TransactionNotFoundError> =>
		Effect.gen(function* () {
			// 1. Look up the transaction by hash
			const tx = yield* node.txPool.getTransaction(params.hash)

			if (!tx.trace) return yield* Effect.fail(new TransactionNotFoundError({ hash: params.hash }))
			return tx.trace
		})
