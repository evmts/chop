import { Data, Effect } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import {
	ExecutionRevertedError,
	InsufficientBalanceError,
	IntrinsicGasTooLowError,
	InvalidTransactionError,
	MaxFeePerGasTooLowError,
	NonceTooLowError,
	NotImpersonatedError,
	SimulationError,
	TransactionRejectedError,
	UnknownBlockError,
	UnknownSignerError,
} from "../handlers/errors.js"
import { revertReason } from "./revert-reason.js"

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 error codes
// ---------------------------------------------------------------------------

/** Standard JSON-RPC 2.0 error codes. */
export const RpcErrorCode = {
	PARSE_ERROR: -32700,
	INVALID_REQUEST: -32600,
	METHOD_NOT_FOUND: -32601,
	INVALID_PARAMS: -32602,
	INTERNAL_ERROR: -32603,
	/** EIP-1474: the node will not include the transaction. */
	TRANSACTION_REJECTED: -32003,
	EXECUTION_REVERTED: 3,
} as const

// ---------------------------------------------------------------------------
// Error types — one per JSON-RPC error code
// ---------------------------------------------------------------------------

/** JSON could not be parsed. Code: -32700. */
export class ParseError extends Data.TaggedError("ParseError")<{
	readonly message: string
}> {}

/** Request is not a valid JSON-RPC 2.0 request. Code: -32600. */
export class InvalidRequestError extends Data.TaggedError("InvalidRequestError")<{
	readonly message: string
}> {}

/** Method does not exist. Code: -32601. */
export class MethodNotFoundError extends Data.TaggedError("MethodNotFoundError")<{
	readonly method: string
}> {}

/** Invalid method parameters. Code: -32602. */
export class InvalidParamsError extends Data.TaggedError("InvalidParamsError")<{
	readonly message: string
}> {}

/** Internal error during procedure execution. Code: -32603. */
export class InternalError extends Data.TaggedError("InternalError")<{
	readonly message: string
	readonly cause?: unknown
}> {}

export class CallRevertedError extends Data.TaggedError("CallRevertedError")<{
	readonly data: string
}> {}

/** Union of all JSON-RPC error types. */
export type RpcError = ParseError | InvalidRequestError | MethodNotFoundError | InvalidParamsError | ExecutionError

/** What can go wrong once the parameters are read. */
export type ExecutionError = InternalError | CallRevertedError | TransactionRejectedError | SimulationError

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Map an RpcError to its numeric JSON-RPC error code. */
export const rpcErrorCode = (error: RpcError): number => {
	switch (error._tag) {
		case "ParseError":
			return RpcErrorCode.PARSE_ERROR
		case "InvalidRequestError":
			return RpcErrorCode.INVALID_REQUEST
		case "MethodNotFoundError":
			return RpcErrorCode.METHOD_NOT_FOUND
		case "InvalidParamsError":
			return RpcErrorCode.INVALID_PARAMS
		case "CallRevertedError":
			return RpcErrorCode.EXECUTION_REVERTED
		case "TransactionRejectedError":
			return RpcErrorCode.TRANSACTION_REJECTED
		case "SimulationError":
			return error.code
		case "InternalError":
			return RpcErrorCode.INTERNAL_ERROR
	}
}

/** Describe a revert, with the reason if its data holds one. */
export const revertMessage = (data: string): string =>
	["execution reverted", revertReason(hexToBytes(data))].filter(Boolean).join(": ")

/** Map an RpcError to a human-readable message string. */
export const rpcErrorMessage = (error: RpcError): string => {
	switch (error._tag) {
		case "ParseError":
			return error.message
		case "InvalidRequestError":
			return error.message
		case "MethodNotFoundError":
			return `Method not found: ${error.method}`
		case "InvalidParamsError":
			return error.message
		case "CallRevertedError":
			return revertMessage(error.data)
		case "TransactionRejectedError":
			return error.message
		case "SimulationError":
			return error.message
		case "InternalError":
			return error.message
	}
}

// ---------------------------------------------------------------------------
// Procedure helpers
// ---------------------------------------------------------------------------

/** Read a non-negative whole number that a client sent as a JSON number, a hex string or a decimal string. */
export const wholeNumber = (value: unknown, what: string): Effect.Effect<bigint, InvalidParamsError> =>
	(typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
	(typeof value === "string" && /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(value))
		? Effect.succeed(BigInt(value))
		: Effect.fail(new InvalidParamsError({ message: `${what} must be a whole number` }))

const isAny = (error: unknown, ...types: readonly (abstract new (...args: never[]) => unknown)[]) =>
	types.some((type) => error instanceof type)

/** Choose the code that tells a client who has to act: the caller, the sender of the transaction or the node. */
const toRpcError = (error: unknown): InvalidParamsError | ExecutionError => {
	if (error instanceof InvalidParamsError || error instanceof SimulationError) return error
	if (error instanceof ExecutionRevertedError) return new CallRevertedError({ data: error.data })
	const message = (error instanceof Error && error.message) || String(error)
	if (isAny(error, UnknownBlockError, UnknownSignerError, NotImpersonatedError, InvalidTransactionError)) {
		return new InvalidParamsError({ message })
	}
	const rejected = isAny(
		error,
		TransactionRejectedError,
		InsufficientBalanceError,
		NonceTooLowError,
		IntrinsicGasTooLowError,
		MaxFeePerGasTooLowError,
	)
	return rejected ? new TransactionRejectedError({ message }) : new InternalError({ message })
}

/** Turn every failure into a JSON-RPC error. A defect is a bug in the node, so it keeps the name of its type. */
export const wrapErrors = <A>(
	effect: Effect.Effect<A, unknown>,
): Effect.Effect<A, InvalidParamsError | ExecutionError> =>
	effect.pipe(
		Effect.mapError(toRpcError),
		Effect.catchAllDefect((defect) => Effect.fail(new InternalError({ message: String(defect) }))),
	)
