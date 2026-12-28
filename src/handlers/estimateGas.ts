import { Effect } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import { intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { ExecuteParams } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { executionCallbacks, pendingContext } from "./blockContext.js"
import { buildExecuteParams, type CallParams } from "./call.js"
import { HandlerError } from "./errors.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for estimateGasHandler. Same as CallParams. */
export type EstimateGasParams = CallParams

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Handler for eth_estimateGas.
 *
 * Executes the call as part of the next block, where the transaction would land,
 * and returns the smallest gas limit with which it succeeds. The search stays within `gas`
 * and the block gas limit.
 * If no data/to is provided, returns the intrinsic cost of an empty contract creation (53000).
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns the estimated gas as bigint.
 */
export const estimateGasHandler =
	(node: TevmNodeShape) =>
	(params: EstimateGasParams): Effect.Effect<bigint, HandlerError> =>
		Effect.gen(function* () {
			// A transaction without a recipient creates a contract, even when it carries no code.
			if (!params.data && !params.to) {
				return intrinsicGasCosts({ data: new Uint8Array(), isCreate: true }, node.releaseSpec).minimum
			}

			const data = yield* Effect.try({
				try: () => hexToBytes(params.data ?? "0x"),
				catch: (cause) => new HandlerError({ message: "Invalid transaction calldata", cause }),
			})
			const { standard, minimum } = intrinsicGasCosts({ data, isCreate: !params.to }, node.releaseSpec)
			const block = yield* pendingContext(node)
			const requested = params.gas ?? block.gasLimit
			const cap = requested < block.gasLimit ? requested : block.gasLimit
			if (cap < minimum) {
				return yield* Effect.fail(
					new HandlerError({ message: `Gas limit ${cap} is below the intrinsic gas ${minimum}` }),
				)
			}
			// A transaction pays its intrinsic gas first. The code gets the rest.
			const limit = cap - standard
			const base: ExecuteParams = {
				...(yield* buildExecuteParams({ ...params, data: params.data ?? "0x" })),
				...(params.to ? {} : { create: true }),
				block,
			}
			const execute = (gas: bigint) =>
				node.evm
					.executeAsync({ ...base, gas }, executionCallbacks(node))
					.pipe(Effect.mapError((cause) => new HandlerError({ message: cause.message, cause })))

			const { success, gasUsed, halt } = yield* execute(limit)
			if (!success) {
				return yield* Effect.fail(new HandlerError({ message: halt ?? "Gas estimation execution failed" }))
			}
			// Gas used can fall short of the gas required: a call forwards at most 63/64 of what is
			// left, and refunds arrive only at the end. The two are usually close, so widen the range
			// from below instead of starting at the limit, then search inside it.
			let enough = gasUsed
			let short = -1n
			for (let step = gasUsed / 64n + 1n; enough < limit && !(yield* execute(enough)).success; step *= 2n) {
				short = enough
				enough = enough + step < limit ? enough + step : limit
			}
			while (short >= 0n && enough - short > 1n) {
				const middle = (short + enough) / 2n
				if ((yield* execute(middle)).success) enough = middle
				else short = middle
			}
			const total = standard + enough
			return total < minimum ? minimum : total
		})
