import { Effect } from "effect"
import { bytesToHex } from "../evm/conversions.js"
import type { TraceResult, TracerConfig } from "../evm/trace-types.js"
import type { ExecuteParams, HostCallbacks } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { warmList } from "./authorizations.js"
import { simulationTarget } from "./blockContext.js"
import { buildExecuteParams, type CallParams } from "./call.js"
import { HandlerError, type UnknownBlockError } from "./errors.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for traceCallHandler. */
export interface TraceCallParams extends CallParams {
	/** Optional tracer configuration. */
	readonly tracerConfig?: TracerConfig
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/** Execute with tracing. A reverted or halted execution still returns the steps it took. */
export const traceExecution = (
	node: TevmNodeShape,
	params: ExecuteParams,
	host: HostCallbacks,
): Effect.Effect<TraceResult, HandlerError> =>
	node.evm.executeWithTrace(params, host).pipe(
		Effect.mapError((e) => new HandlerError({ message: e.message, cause: e })),
		Effect.map((result) => ({
			gas: result.gasUsed,
			failed: !result.success,
			returnValue: bytesToHex(result.output),
			structLogs: result.structLogs,
		})),
	)

/**
 * Handler for debug_traceCall.
 * Executes EVM bytecode with tracing, collecting structLog entries for each opcode.
 *
 * If `to` is provided, looks up the code at that address and uses `data` as calldata.
 * If `to` is omitted, uses `data` as raw bytecode directly.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes trace call params and returns the trace result.
 */
export const traceCallHandler =
	(node: TevmNodeShape) =>
	(params: TraceCallParams): Effect.Effect<TraceResult, HandlerError | UnknownBlockError> =>
		Effect.gen(function* () {
			const { block, host, delegations } = yield* simulationTarget(node, params)
			const execute = yield* buildExecuteParams(params, "traceCall")
			return yield* traceExecution(node, { ...execute, ...warmList(params.accessList, delegations), block }, host)
		})
