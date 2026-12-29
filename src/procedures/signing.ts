// JSON-RPC methods that sign with the node's development keys.

import { Effect } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import { signMessageHandler, signTransactionHandler, signTypedDataHandler } from "../handlers/index.js"
import type { TevmNodeShape } from "../node/index.js"
import { type ExecutionError, InvalidParamsError, wrapErrors } from "./errors.js"
import { type Procedure, transactionParams } from "./eth.js"

const invalid = (message: string) => new InvalidParamsError({ message })

const addressParam = (value: unknown): Effect.Effect<string, InvalidParamsError> =>
	typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value)
		? Effect.succeed(value)
		: Effect.fail(invalid("The signer must be a 20-byte address"))

const signMessage = (
	node: TevmNodeShape,
	address: unknown,
	message: unknown,
): Effect.Effect<string, ExecutionError | InvalidParamsError> =>
	wrapErrors(
		Effect.gen(function* () {
			const from = yield* addressParam(address)
			// Signing the characters of a mistyped value would return a valid signature of the wrong bytes.
			if (typeof message !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(message)) {
				return yield* Effect.fail(invalid("The message must be 0x hex bytes"))
			}
			return yield* signMessageHandler(node)(from, hexToBytes(message))
		}),
	)

/** personal_sign(message, address) → 65-byte signature. */
export const personalSign =
	(node: TevmNodeShape): Procedure =>
	([message, address]) =>
		signMessage(node, address, message)

/** eth_sign(address, message) → the same signature as personal_sign. */
export const ethSign =
	(node: TevmNodeShape): Procedure =>
	([address, message]) =>
		signMessage(node, address, message)

/** The library encodes integers from bigints and strings. JSON numbers above 2^53 have already lost digits. */
const readInteger = (value: unknown): unknown => {
	if (typeof value !== "number") return value
	if (!Number.isSafeInteger(value)) throw invalid(`Write ${value} as a string, because JSON numbers lose digits`)
	return value.toString()
}

/** eth_signTypedData_v4(address, typedData) → 65-byte signature. Clients send the data as an object or as JSON. */
export const ethSignTypedData =
	(node: TevmNodeShape): Procedure =>
	([address, data]) =>
		wrapErrors(
			Effect.gen(function* () {
				const from = yield* addressParam(address)
				const typed = yield* Effect.try({
					try: () =>
						JSON.parse(typeof data === "string" ? data : (JSON.stringify(data) ?? ""), (_key, value) =>
							readInteger(value),
						),
					catch: (e) => (e instanceof InvalidParamsError ? e : invalid("Typed data must be an object or its JSON")),
				})
				return yield* signTypedDataHandler(node)(from, typed).pipe(
					Effect.catchTag("HandlerError", ({ message }) => Effect.fail(invalid(message))),
				)
			}),
		)

/** eth_signTransaction(transaction) → signed bytes for eth_sendRawTransaction. */
export const ethSignTransaction =
	(node: TevmNodeShape): Procedure =>
	([transaction]) =>
		wrapErrors(
			Effect.gen(function* () {
				return yield* signTransactionHandler(node)(yield* transactionParams(node, transaction))
			}),
		)
