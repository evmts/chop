import { Effect } from "effect"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import { intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { ExecuteParams } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { warmList } from "./authorizations.js"
import { simulationTarget } from "./blockContext.js"
import { buildExecuteParams, type CallParams } from "./call.js"
import { ExecutionRevertedError, HandlerError, TransactionRejectedError, type UnknownBlockError } from "./errors.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for estimateGasHandler. Same as CallParams. */
export type EstimateGasParams = CallParams

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/** Check a transaction for the next block, or for `params.block`, and return a function that runs it without keeping its changes. */
export const prepareTrial = (node: TevmNodeShape, params: CallParams) =>
	Effect.gen(function* () {
		const calldata = params.data ?? "0x"
		const data = yield* Effect.try({
			try: () => hexToBytes(calldata),
			catch: (cause) => new HandlerError({ message: "Invalid transaction calldata", cause }),
		})
		// The transaction would land in the block after the latest one.
		const target = params.block === undefined || params.block === "latest" ? "pending" : params.block
		const { block, host, delegations } = yield* simulationTarget(node, { ...params, block: target })
		const requested = params.gas ?? block.gasLimit
		const cap = requested < block.gasLimit ? requested : block.gasLimit
		const base: ExecuteParams = {
			...(yield* buildExecuteParams({ ...params, data: calldata })),
			// A transaction without a recipient creates a contract, even when it carries no code.
			...(params.to ? {} : { create: true }),
			block,
		}
		/** `gas` is what the code gets. By default that is the limit minus the intrinsic gas, which is paid first. */
		const trial = (overrides: Pick<ExecuteParams, "gas" | "accessList" | "recordAccess"> = {}) =>
			Effect.gen(function* () {
				const execute = { ...base, ...overrides }
				const { accessList } = execute
				const { standard, floor, minimum } = intrinsicGasCosts(
					{
						data,
						isCreate: !params.to,
						...(accessList ? { accessList } : {}),
						authorizationCount: params.authorizationList?.length ?? 0,
					},
					node.releaseSpec,
				)
				if (cap < minimum) {
					return yield* Effect.fail(
						new TransactionRejectedError({ message: `gas required exceeds allowance (${cap})` }),
					)
				}
				const limit = cap - standard
				const result = yield* node.evm
					.executeAsync({ ...execute, ...warmList(accessList, delegations), gas: overrides.gas ?? limit }, host)
					.pipe(Effect.mapError((cause) => new HandlerError({ message: cause.message, cause })))
				const refund = (result.refund ?? 0n) + delegations.refund
				return { result: { ...result, refund }, standard, floor, minimum, limit }
			})
		return { trial }
	})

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
	(
		params: EstimateGasParams,
	): Effect.Effect<bigint, HandlerError | UnknownBlockError | ExecutionRevertedError | TransactionRejectedError> =>
		Effect.gen(function* () {
			// A transaction without a recipient creates a contract, even when it carries no code.
			if (!params.data && !params.to) {
				return intrinsicGasCosts({ data: new Uint8Array(), isCreate: true }, node.releaseSpec).minimum
			}

			const { trial } = yield* prepareTrial(node, params)
			const { result, standard, minimum, limit } = yield* trial()
			const { success, gasUsed, halt } = result
			const succeeds = (gas: bigint) => Effect.map(trial({ gas }), ({ result }) => result.success)
			if (!success) {
				return yield* Effect.fail(
					halt === undefined
						? new ExecutionRevertedError({ message: "execution reverted", data: bytesToHex(result.output) })
						: halt === "out of gas"
							? new TransactionRejectedError({ message: `gas required exceeds allowance (${standard + limit})` })
							: new HandlerError({ message: halt }),
				)
			}
			// Gas used can fall short of the gas required: a call forwards at most 63/64 of what is
			// left, and refunds arrive only at the end. The two are usually close, so widen the range
			// from below instead of starting at the limit, then search inside it.
			let enough = gasUsed
			let short = -1n
			for (let step = gasUsed / 64n + 1n; enough < limit && !(yield* succeeds(enough)); step *= 2n) {
				short = enough
				enough = enough + step < limit ? enough + step : limit
			}
			while (short >= 0n && enough - short > 1n) {
				const middle = (short + enough) / 2n
				if (yield* succeeds(middle)) enough = middle
				else short = middle
			}
			const total = standard + enough
			return total < minimum ? minimum : total
		})
