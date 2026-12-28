import { Effect } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import { intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { TevmNodeShape } from "../node/index.js"
import { pendingContext } from "./blockContext.js"
import { type CallParams, callHandler } from "./call.js"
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
 * and returns the gas used.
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
			const isCreate = params.to === undefined
			const { standard, minimum } = intrinsicGasCosts({ data, isCreate }, node.releaseSpec)
			const result = yield* callHandler(node, yield* pendingContext(node))(params)
			if (!result.success) return yield* Effect.fail(new HandlerError({ message: "Gas estimation execution failed" }))
			const deposit = isCreate ? 200n * BigInt(result.output.length) : 0n
			const total = standard + result.gasUsed + deposit
			return total < minimum ? minimum : total
		})
