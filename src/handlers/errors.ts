import { Data } from "effect"

/**
 * Error raised by handler-layer business logic.
 * Wraps lower-level errors (e.g. WasmExecutionError) into a handler-level tag.
 *
 * @example
 * ```ts
 * import { HandlerError } from "#handlers/errors"
 * import { Effect } from "effect"
 *
 * const program = Effect.fail(new HandlerError({ message: "call reverted" }))
 *
 * program.pipe(
 *   Effect.catchTag("HandlerError", (e) => Effect.log(e.message))
 * )
 * ```
 */
export class HandlerError extends Data.TaggedError("HandlerError")<{
	readonly message: string
	readonly cause?: unknown
}> {}

// ---------------------------------------------------------------------------
// Transaction-specific errors
// ---------------------------------------------------------------------------

/** Sender does not have enough ETH to cover value + gas * gasPrice. */
export class InsufficientBalanceError extends Data.TaggedError("InsufficientBalanceError")<{
	readonly message: string
	readonly required: bigint
	readonly available: bigint
}> {}

/** Transaction nonce is lower than the account's current nonce. */
export class NonceTooLowError extends Data.TaggedError("NonceTooLowError")<{
	readonly message: string
	readonly expected: bigint
	readonly actual: bigint
}> {}

/** Gas limit is below the intrinsic gas cost for the transaction. */
export class IntrinsicGasTooLowError extends Data.TaggedError("IntrinsicGasTooLowError")<{
	readonly message: string
	readonly required: bigint
	readonly provided: bigint
}> {}

/** maxFeePerGas is below the block's baseFee. */
export class MaxFeePerGasTooLowError extends Data.TaggedError("MaxFeePerGasTooLowError")<{
	readonly message: string
	readonly maxFeePerGas: bigint
	readonly baseFee: bigint
}> {}

/** The transaction cannot enter a block, for a reason that has no type of its own. */
export class TransactionRejectedError extends Data.TaggedError("TransactionRejectedError")<{
	readonly message: string
}> {}

/** The bytes are not a signed transaction that this node can read. */
export class InvalidTransactionError extends Data.TaggedError("InvalidTransactionError")<{
	readonly message: string
	readonly cause?: unknown
}> {}

/** A simulated block or call breaks a rule of eth_simulateV1, which gives each one its own code. */
export class SimulationError extends Data.TaggedError("SimulationError")<{
	readonly message: string
	readonly code: number
}> {}

/** Code gave up with REVERT and returned this data. */
export class ExecutionRevertedError extends Data.TaggedError("ExecutionRevertedError")<{
	readonly message: string
	/** 0x-prefixed. */
	readonly data: string
}> {}

/** The requested block does not exist here, or its state is not available. */
export class UnknownBlockError extends Data.TaggedError("UnknownBlockError")<{
	readonly message: string
}> {}

/** The node holds no private key for the address that should sign. */
export class UnknownSignerError extends Data.TaggedError("UnknownSignerError")<{
	readonly message: string
}> {}

/** Transaction not found in the pool or chain. */
export class TransactionNotFoundError extends Data.TaggedError("TransactionNotFoundError")<{
	readonly hash: string
}> {
	override get message() {
		return `Transaction ${this.hash} not found`
	}
}

/** Sender is not a known account and not impersonated. */
export class NotImpersonatedError extends Data.TaggedError("NotImpersonatedError")<{
	readonly address: string
}> {
	override get message() {
		return `No private key for ${this.address}. Use an address from eth_accounts, or call anvil_impersonateAccount first`
	}
}
