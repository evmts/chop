import { Effect } from "effect"
import {
	HandlerError,
	traceCallHandler,
	traceCallTree,
	traceEach,
	traceTransactionHandler,
	traceTransactionTree,
} from "../handlers/index.js"
import type { TevmNodeShape } from "../node/index.js"
import { wrapErrors } from "./errors.js"
import type { Procedure } from "./eth.js"
import { bigintToHex, callParams } from "./eth.js"
import { findBlock } from "./eth-reads.js"
import { blockParam, overrideParams } from "./simulation-params.js"
import { tracerParam } from "./tracers.js"

// ---------------------------------------------------------------------------
// Serialization helpers
// ---------------------------------------------------------------------------

/**
 * Serialize a StructLog for JSON-RPC output.
 * Converts bigint fields to hex strings for JSON compatibility.
 */
const serializeStructLog = (log: import("../evm/trace-types.js").StructLog): Record<string, unknown> => ({
	pc: log.pc,
	op: log.op,
	gas: bigintToHex(log.gas),
	gasCost: bigintToHex(log.gasCost),
	depth: log.depth,
	stack: log.stack,
	memory: log.memory,
	storage: log.storage,
})

/**
 * Serialize a TraceResult for JSON-RPC output.
 * Converts gas from bigint to hex.
 */
const serializeTraceResult = (result: import("../evm/trace-types.js").TraceResult): Record<string, unknown> => ({
	gas: bigintToHex(result.gas),
	failed: result.failed,
	returnValue: result.returnValue,
	structLogs: result.structLogs.map(serializeStructLog),
})

// ---------------------------------------------------------------------------
// Procedures
// ---------------------------------------------------------------------------

/** debug_traceCall → trace result object with structLogs. */
export const debugTraceCall =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const { stateOverrides, blockOverrides } = (params[2] ?? {}) as Record<string, unknown>
				const report = yield* tracerParam(params[2])
				const call = {
					...(yield* callParams(params[0])),
					...(yield* blockParam(params[1])),
					...(yield* overrideParams(stateOverrides, blockOverrides)),
				}
				return report
					? report(yield* traceCallTree(node)(call))
					: serializeTraceResult(yield* traceCallHandler(node)(call))
			}),
		)

/** Trace one transaction with the tracer that `options` names. */
const transactionTrace = (node: TevmNodeShape, options: unknown) =>
	Effect.map(
		tracerParam(options),
		(report) => (hash: string) =>
			report
				? Effect.map(traceTransactionTree(node)(hash), report)
				: Effect.map(traceTransactionHandler(node)({ hash }), serializeTraceResult),
	)

/** debug_traceTransaction → trace result object with structLogs, or the result of the named tracer. */
export const debugTraceTransaction =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(Effect.flatMap(transactionTrace(node, params[1]), (trace) => trace(params[0] as string)))

/** Trace every transaction of a block, which a number, tag or hash selects. */
const blockTrace =
	(node: TevmNodeShape): Procedure =>
	([block, options]) =>
		wrapErrors(
			Effect.gen(function* () {
				const trace = yield* transactionTrace(node, options)
				const found = yield* findBlock(node, block)
				if (!found) return yield* Effect.fail(new HandlerError({ message: `Block ${String(block)} not found` }))
				return yield* traceEach(node.blockchain.getBlock(found.hash), trace)
			}),
		)

/** debug_traceBlockByNumber → array of trace results (one per tx). */
export const debugTraceBlockByNumber = blockTrace

/** debug_traceBlockByHash → array of trace results (one per tx). */
export const debugTraceBlockByHash = blockTrace
