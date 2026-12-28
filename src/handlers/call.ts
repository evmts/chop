import { Effect } from "effect"
import { bigintToBytes32, hexToBytes } from "../evm/conversions.js"
import type { AccessList, BlockContext, ExecuteParams } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { executionCallbacks, latestContext } from "./blockContext.js"
import { HandlerError } from "./errors.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for callHandler. */
export interface CallParams {
	/** Target contract address (0x-prefixed hex). If omitted, `data` is treated as raw bytecode. */
	readonly to?: string
	/** Caller address (0x-prefixed hex). Defaults to zero address. */
	readonly from?: string
	/** Calldata or bytecode (0x-prefixed hex). */
	readonly data?: string
	/** Value to send in wei. */
	readonly value?: bigint
	/** Gas limit. Defaults to 10_000_000. Larger values than `MAX_SIMULATION_GAS` are lowered to it. */
	readonly gas?: bigint
	/** Gas price in wei that GASPRICE reports. Defaults to 0. No fee is charged. */
	readonly gasPrice?: bigint
	/** Accounts and storage slots that start warm. */
	readonly accessList?: AccessList
}

/** Result of a call execution. */
export interface CallResult {
	/** Whether execution completed successfully. */
	readonly success: boolean
	/** Output data from RETURN. */
	readonly output: Uint8Array
	/** Gas consumed. */
	readonly gasUsed: bigint
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Most gas one simulation can use. Without a cap, a loop with a huge limit would hold up every change. */
export const MAX_SIMULATION_GAS = 50_000_000n

/** With `to`, run the code stored there on `data`. Without it, run `data` itself as code. */
export const buildExecuteParams = (params: CallParams, name = "call"): Effect.Effect<ExecuteParams, HandlerError> =>
	Effect.gen(function* () {
		if (!params.to && !params.data) {
			return yield* Effect.fail(new HandlerError({ message: `${name} requires either 'to' or 'data'` }))
		}
		return {
			...(params.to
				? { address: hexToBytes(params.to), ...(params.data ? { calldata: hexToBytes(params.data) } : {}) }
				: { bytecode: hexToBytes(params.data ?? "0x") }),
			...(params.from ? { caller: hexToBytes(params.from) } : {}),
			...(params.value !== undefined ? { value: bigintToBytes32(params.value) } : {}),
			...(params.gas !== undefined ? { gas: params.gas < MAX_SIMULATION_GAS ? params.gas : MAX_SIMULATION_GAS } : {}),
			...(params.gasPrice !== undefined ? { gasPrice: params.gasPrice } : {}),
			...(params.accessList ? { accessList: params.accessList } : {}),
		}
	})

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Handler for eth_call.
 * Executes EVM bytecode against the current state without modifying it.
 *
 * If `to` is provided, looks up the code at that address and uses `data` as calldata.
 * If `to` is omitted, uses `data` as raw bytecode directly.
 *
 * @param node - The TevmNode facade.
 * @param block - Block to run in. Defaults to the latest block.
 * @returns A function that takes call params and returns the execution result.
 */
export const callHandler =
	(node: TevmNodeShape, block?: BlockContext) =>
	(params: CallParams): Effect.Effect<CallResult, HandlerError> =>
		Effect.gen(function* () {
			const executeParams = { ...(yield* buildExecuteParams(params)), block: block ?? (yield* latestContext(node)) }
			const { success, output, gasUsed, halt } = yield* node.evm
				.executeAsync(executeParams, executionCallbacks(node))
				.pipe(
					Effect.catchTag("WasmExecutionError", (e) => Effect.fail(new HandlerError({ message: e.message, cause: e }))),
				)
			if (halt) return yield* Effect.fail(new HandlerError({ message: halt }))
			return { success, output, gasUsed } satisfies CallResult
		})
