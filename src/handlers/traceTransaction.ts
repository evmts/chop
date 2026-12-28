import { Effect } from "effect"
import { hostFromReads } from "../evm/host-state.js"
import type { TraceResult } from "../evm/trace-types.js"
import type { TevmNodeShape } from "../node/index.js"
import type { TransactionNotFoundError } from "./errors.js"
import { traceCallHandler, traceExecution } from "./traceCall.js"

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
 * Looks up a transaction by hash and runs its original execution again with
 * tracing to produce structLog entries.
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

			// 2. Replay the recorded execution against the state it read. Transactions added to the
			//    pool without running have no record, so trace those as a call on current state.
			const trace = tx.execution
				? traceExecution(node, tx.execution.params, hostFromReads(tx.execution.reads))
				: traceCallHandler(node)({
						from: tx.from,
						...(tx.to !== undefined ? { to: tx.to } : {}),
						...(tx.data !== undefined && tx.data !== "0x" ? { data: tx.data } : {}),
						value: tx.value,
						gas: tx.gas,
					})
			return yield* trace.pipe(
				// The execution excludes intrinsic gas, refunds and the calldata floor. The receipt includes them.
				Effect.map((result) => ({ ...result, gas: tx.gasUsed ?? result.gas })),
				Effect.catchTag("HandlerError", () =>
					Effect.succeed({ gas: 0n, failed: true, returnValue: "0x", structLogs: [] } satisfies TraceResult),
				),
			)
		})
