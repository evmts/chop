import { Effect } from "effect"
import { addressHex, bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { AccessListEntry } from "../evm/intrinsic-gas.js"
import type { TevmNodeShape } from "../node/index.js"
import { prepare, simulate } from "../node/transaction.js"
import type { CallParams } from "./call.js"
import { HandlerError } from "./errors.js"

export type EstimateGasParams = CallParams & {
	readonly accessList?: readonly AccessListEntry[]
	readonly nonce?: bigint
}

export const estimateGasHandler =
	(node: TevmNodeShape) =>
	(params: EstimateGasParams): Effect.Effect<bigint, HandlerError> =>
		node.exclusive(
			Effect.gen(function* () {
				const { data, gas, value, minimum, accessList } = yield* Effect.try({
					try: () => prepare(node, params),
					catch: (cause) => new HandlerError({ message: "Invalid transaction calldata", cause }),
				})
				if (gas < minimum) return yield* Effect.fail(new HandlerError({ message: "Intrinsic gas too low" }))
				const from = addressHex(params.from ?? `0x${"00".repeat(20)}`)
				const nonce = params.nonce ?? (yield* node.hostAdapter.getAccount(hexToBytes(from))).nonce
				const result = yield* simulate(
					node,
					{
						from,
						nonce,
						data: bytesToHex(data),
						gas,
						value,
						gasPrice: 0n,
						hash: "0x",
						...(params.to ? { to: params.to.toLowerCase() } : {}),
						...(accessList ? { accessList } : {}),
					},
					false,
				)
				if (!result.executed.status)
					return yield* Effect.fail(new HandlerError({ message: "Gas estimation execution failed" }))
				return result.gasUsed
			}),
		)
