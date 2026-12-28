import { Effect } from "effect"
import type { Block } from "../blockchain/block-store.js"
import type { BlockNotFoundError } from "../blockchain/errors.js"
import type { TraceResult } from "../evm/trace-types.js"
import type { TevmNodeShape } from "../node/index.js"
import { HandlerError, TransactionNotFoundError } from "./errors.js"
import { traceTransactionHandler } from "./traceTransaction.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Result entry for each traced transaction in a block. */
export interface BlockTraceResult {
	/** Transaction hash. */
	readonly txHash: string
	/** Trace result for this transaction. */
	readonly result: TraceResult
}

/** Parameters for traceBlockByNumberHandler. */
export interface TraceBlockByNumberParams {
	/** Block number. */
	readonly blockNumber: bigint
}

/** Parameters for traceBlockByHashHandler. */
export interface TraceBlockByHashParams {
	/** Block hash (0x-prefixed). */
	readonly blockHash: string
}

// ---------------------------------------------------------------------------
// Shared trace-all-txs-in-block logic
// ---------------------------------------------------------------------------

/** Find a block and trace each of its transactions with `trace`. */
export const traceEach = <A, E>(
	find: Effect.Effect<Block, BlockNotFoundError>,
	trace: (hash: string) => Effect.Effect<A, E>,
): Effect.Effect<
	readonly { readonly txHash: string; readonly result: A }[],
	HandlerError | Exclude<E, E & TransactionNotFoundError>
> =>
	Effect.gen(function* () {
		const block = yield* find.pipe(
			Effect.mapError(({ identifier }) => new HandlerError({ message: `Block ${identifier} not found` })),
		)
		return yield* Effect.forEach(block.transactionHashes ?? [], (txHash) =>
			trace(txHash).pipe(
				Effect.map((result) => ({ txHash, result })),
				Effect.catchIf(
					(error): error is E & TransactionNotFoundError => error instanceof TransactionNotFoundError,
					() => Effect.fail(new HandlerError({ message: `Transaction ${txHash} not found in pool` })),
				),
			),
		)
	})

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/**
 * Handler for debug_traceBlockByNumber.
 * Resolves a block by number and traces all its transactions.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns an array of trace results.
 */
export const traceBlockByNumberHandler =
	(node: TevmNodeShape) =>
	(params: TraceBlockByNumberParams): Effect.Effect<readonly BlockTraceResult[], HandlerError> =>
		traceEach(node.blockchain.getBlockByNumber(params.blockNumber), (hash) => traceTransactionHandler(node)({ hash }))

/**
 * Handler for debug_traceBlockByHash.
 * Resolves a block by hash and traces all its transactions.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns an array of trace results.
 */
export const traceBlockByHashHandler =
	(node: TevmNodeShape) =>
	(params: TraceBlockByHashParams): Effect.Effect<readonly BlockTraceResult[], HandlerError> =>
		traceEach(node.blockchain.getBlock(params.blockHash), (hash) => traceTransactionHandler(node)({ hash }))
