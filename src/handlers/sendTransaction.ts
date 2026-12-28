import { Effect } from "effect"
import { bigintToBytes32, bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { ConversionError } from "../evm/errors.js"
import { intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { AccessList, BlockContext, ExecuteParams, ExecuteResult } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { nextHeader } from "../node/mining.js"
import type { SignedEnvelope } from "../node/tx-pool.js"
import { contextFor, executionCallbacks } from "./blockContext.js"
import {
	HandlerError,
	InsufficientBalanceError,
	IntrinsicGasTooLowError,
	MaxFeePerGasTooLowError,
	NonceTooLowError,
	NotImpersonatedError,
} from "./errors.js"
import { configuredBlockOptions, mineConfiguredBlocks } from "./mine.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for sendTransactionHandler. */
export interface SendTransactionParams {
	/** Sender address (0x-prefixed hex). Required. */
	readonly from: string
	/** Recipient address (0x-prefixed hex). Omit for contract creation. */
	readonly to?: string
	/** Value to send in wei. Defaults to 0. */
	readonly value?: bigint
	/** Gas limit. Defaults to 10_000_000. */
	readonly gas?: bigint
	/** Max fee per gas (EIP-1559). Defaults to baseFee. */
	readonly maxFeePerGas?: bigint
	/** Max priority fee per gas (EIP-1559). Defaults to 0. */
	readonly maxPriorityFeePerGas?: bigint
	/** Legacy gas price. Used if maxFeePerGas is not set. */
	readonly gasPrice?: bigint
	/** Explicit nonce. If omitted, uses account's current nonce. */
	readonly nonce?: bigint
	/** Calldata (0x-prefixed hex). */
	readonly data?: string
	/** Accounts and storage slots that start warm (EIP-2930). */
	readonly accessList?: AccessList
}

/** Result of a successful sendTransaction. */
export interface SendTransactionResult {
	/** Transaction hash (0x-prefixed, 32 bytes). */
	readonly hash: string
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Default gas limit for transactions. */
const DEFAULT_GAS = 10_000_000n

/**
 * Compute a deterministic transaction hash from sender + nonce.
 * In a real implementation this would be keccak256 of the RLP-encoded tx.
 * For our local devnet, we use a simpler deterministic hash.
 */
const computeTxHash = (from: string, nonce: bigint): string => {
	// Simple deterministic hash: pad from + nonce into 32 bytes
	const fromClean = from.toLowerCase().replace("0x", "")
	const nonceHex = nonce.toString(16).padStart(24, "0")
	return `0x${fromClean}${nonceHex}`
}

/**
 * Calculate effective gas price for EIP-1559 transactions.
 *
 * effectiveGasPrice = min(maxFeePerGas, baseFee + maxPriorityFeePerGas)
 */
const calculateEffectiveGasPrice = (
	baseFee: bigint,
	maxFeePerGas?: bigint,
	maxPriorityFeePerGas?: bigint,
	gasPrice?: bigint,
): bigint => {
	// Legacy gas price takes precedence if EIP-1559 fields not set
	if (maxFeePerGas === undefined && gasPrice !== undefined) {
		return gasPrice
	}

	const maxFee = maxFeePerGas ?? baseFee
	const priorityFee = maxPriorityFeePerGas ?? 0n

	// EIP-1559: effective = min(maxFee, baseFee + priorityFee)
	const basePlusPriority = baseFee + priorityFee
	return maxFee < basePlusPriority ? maxFee : basePlusPriority
}

/**
 * Wrap hexToBytes in Effect.try so ConversionError becomes a typed failure
 * rather than a thrown defect inside Effect.gen.
 */
const safeHexToBytes = (hex: string): Effect.Effect<Uint8Array, ConversionError> =>
	Effect.try({
		try: () => hexToBytes(hex),
		catch: (e) => e as ConversionError,
	})

/**
 * Run a transaction. A create runs its data as init code at the CREATE address. A call runs
 * the code or precompile at `to`, and is a plain transfer when there is neither.
 * REVERT keeps the unspent gas. Any other halt consumes it all.
 */
const executeTransaction = (
	node: TevmNodeShape,
	tx: {
		readonly from: Uint8Array
		readonly to?: string
		readonly nonce: bigint
		readonly data: Uint8Array
		readonly value: bigint
		readonly prepaidGas: bigint
		readonly gas: bigint
		readonly gasPrice: bigint
		readonly block: BlockContext
		readonly accessList?: AccessList
	},
) =>
	Effect.gen(function* () {
		const { from, to, data, value, ...rest } = tx
		const params: ExecuteParams = {
			...rest,
			caller: from,
			value: bigintToBytes32(value),
			...(to === undefined ? { create: true, bytecode: data } : { address: yield* safeHexToBytes(to), calldata: data }),
		}
		const result = yield* node.evm
			.executeAsync(params, executionCallbacks(node))
			.pipe(Effect.mapError((cause) => new HandlerError({ message: cause.message, cause })))
		return { params, result }
	})

/** Persist what a successful execution changed. */
const commitExecution = (node: TevmNodeShape, result: ExecuteResult): Effect.Effect<void> =>
	Effect.gen(function* () {
		for (const address of result.deletedAccounts ?? []) yield* node.hostAdapter.deleteAccount(address)
		for (const { address, nonce, balance, code } of result.accountWrites ?? []) {
			const existing = yield* node.hostAdapter.getAccount(address)
			yield* node.hostAdapter.setAccount(address, {
				...existing,
				nonce,
				balance,
				// Same non-empty code marker as anvil_setCode
				...(code ? { code, codeHash: new Uint8Array(32).fill(code.length > 0 ? 1 : 0) } : {}),
			})
		}
		for (const { address, slot, value } of result.storageWrites ?? []) {
			yield* node.hostAdapter.setStorage(address, slot, value).pipe(Effect.orDie)
		}
	})

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export type TransactionError =
	| HandlerError
	| InsufficientBalanceError
	| NonceTooLowError
	| IntrinsicGasTooLowError
	| MaxFeePerGasTooLowError
	| ConversionError

/**
 * Handler for eth_sendTransaction. The node signs for its own accounts and for impersonated ones.
 */
export const sendTransactionHandler =
	(node: TevmNodeShape) =>
	(params: SendTransactionParams): Effect.Effect<SendTransactionResult, TransactionError | NotImpersonatedError> =>
		Effect.gen(function* () {
			yield* safeHexToBytes(params.from)
			const fromLower = params.from.toLowerCase()
			const isKnownAccount = node.accounts.some((a) => a.address.toLowerCase() === fromLower)
			if (!isKnownAccount && !node.impersonationManager.isImpersonated(fromLower)) {
				return yield* Effect.fail(new NotImpersonatedError({ address: params.from }))
			}
			return yield* runTransaction(node)(params)
		})

/**
 * Run a transaction whose sender is already authorized.
 *
 * Full validation pipeline:
 * 1. Get sender account
 * 2. Validate nonce (if explicit)
 * 3. Calculate effective gas price (EIP-1559)
 * 4. Validate maxFeePerGas >= baseFee
 * 5. Calculate intrinsic gas
 * 6. Validate gas >= intrinsic
 * 7. Validate balance >= value + gas * maxFeePerGas (worst-case reservation)
 * 8. Choose the transaction hash
 * 9. Execute, then apply refunds and the calldata floor
 * 10. Commit the state changes of a successful execution
 * 11. Charge the sender and advance its nonce
 * 12. Store tx in pool as pending
 * 13. If auto-mine mode: mine(1) → creates block, marks mined, creates receipt
 */
export const runTransaction =
	(node: TevmNodeShape) =>
	(params: SendTransactionParams, envelope?: SignedEnvelope): Effect.Effect<SendTransactionResult, TransactionError> =>
		Effect.gen(function* () {
			const fromBytes = yield* safeHexToBytes(params.from)
			const value = params.value ?? 0n
			const gasLimit = params.gas ?? DEFAULT_GAS
			const calldataBytes = params.data ? yield* safeHexToBytes(params.data) : new Uint8Array(0)

			// 1. Get sender account
			const senderAccount = yield* node.hostAdapter.getAccount(fromBytes)

			// 2. Validate nonce
			const txNonce = params.nonce ?? senderAccount.nonce
			if (txNonce < senderAccount.nonce) {
				return yield* Effect.fail(
					new NonceTooLowError({
						message: `nonce too low: expected ${senderAccount.nonce}, got ${txNonce}`,
						expected: senderAccount.nonce,
						actual: txNonce,
					}),
				)
			}

			// A signed nonce cannot be adjusted, and the node keeps no queue for the transactions that must come first.
			if (envelope && txNonce > senderAccount.nonce) {
				return yield* Effect.fail(
					new HandlerError({ message: `nonce too high: expected ${senderAccount.nonce}, got ${txNonce}` }),
				)
			}

			// 3. Price an automatic transaction with the same settings as its block.
			const latestBlock = yield* node.blockchain
				.getHead()
				.pipe(Effect.catchTag("GenesisError", () => Effect.die("Chain not initialized")))
			const mode = yield* node.mining.getMode()
			const settings = yield* configuredBlockOptions(node)
			const options = mode === "auto" ? settings : undefined
			// Without auto-mining the code still runs now, so it sees the next block as currently configured.
			const blockContext = yield* contextFor(node, nextHeader(latestBlock, settings))
			const baseFee = options?.baseFeePerGas ?? latestBlock.baseFeePerGas

			// 4. Validate maxFeePerGas >= baseFee (reject underpriced EIP-1559 txs)
			//    A signed gas price is a cap as well. An unsigned one may be below the base fee, for convenience.
			const maxFeePerGas = params.maxFeePerGas ?? (envelope ? params.gasPrice : undefined)
			if (maxFeePerGas !== undefined && maxFeePerGas < baseFee) {
				return yield* Effect.fail(
					new MaxFeePerGasTooLowError({
						message: `maxFeePerGas (${maxFeePerGas}) < baseFee (${baseFee})`,
						maxFeePerGas,
						baseFee,
					}),
				)
			}

			const effectiveGasPrice = calculateEffectiveGasPrice(
				baseFee,
				params.maxFeePerGas,
				params.maxPriorityFeePerGas,
				params.gasPrice,
			)

			// 5. Calculate intrinsic gas
			const { standard, minimum } = intrinsicGasCosts(
				{
					data: calldataBytes,
					isCreate: params.to === undefined,
					...(params.accessList ? { accessList: params.accessList } : {}),
				},
				node.releaseSpec,
			)

			// 6. Validate gas >= intrinsic
			if (gasLimit < minimum) {
				return yield* Effect.fail(
					new IntrinsicGasTooLowError({
						message: `intrinsic gas too low: need ${minimum}, got ${gasLimit}`,
						required: minimum,
						provided: gasLimit,
					}),
				)
			}

			// The block could never include it, and running it first could take unbounded time.
			if (params.gas !== undefined && gasLimit > (settings.gasLimit ?? latestBlock.gasLimit)) {
				return yield* Effect.fail(new HandlerError({ message: "Transaction exceeds the block gas limit" }))
			}

			// 7. Validate balance >= value + gas * maxGasPrice (worst-case reservation)
			//    For EIP-1559: reserve gasLimit * maxFeePerGas (not effectiveGasPrice)
			//    For legacy: reserve gasLimit * gasPrice
			const maxGasPrice =
				params.maxFeePerGas === undefined && params.gasPrice !== undefined
					? params.gasPrice
					: (params.maxFeePerGas ?? baseFee)
			const maxCost = value + gasLimit * maxGasPrice
			if (senderAccount.balance < maxCost) {
				return yield* Effect.fail(
					new InsufficientBalanceError({
						message: `insufficient balance: need ${maxCost}, have ${senderAccount.balance}`,
						required: maxCost,
						available: senderAccount.balance,
					}),
				)
			}

			// 8. Unsigned transactions get a deterministic hash from sender + nonce
			const txHash = envelope?.hash ?? computeTxHash(params.from, txNonce)

			// 9. Run the transaction against current state. Nothing is stored yet.
			const prepaidGas = gasLimit * effectiveGasPrice
			const execution = yield* executeTransaction(node, {
				from: fromBytes,
				...(params.to !== undefined ? { to: params.to } : {}),
				nonce: txNonce,
				data: calldataBytes,
				value,
				gas: gasLimit - standard,
				prepaidGas,
				gasPrice: effectiveGasPrice,
				block: blockContext,
				...(params.accessList ? { accessList: params.accessList } : {}),
			})
			const { result } = execution
			const spentGas = standard + result.gasUsed
			// EIP-3529 caps the refund at a fifth of the gas spent. The calldata floor applies after it.
			const refund = result.refund ?? 0n
			const standardGasUsed = spentGas - (refund < spentGas / 5n ? refund : spentGas / 5n)
			const gasUsed = standardGasUsed < minimum ? minimum : standardGasUsed
			if (options && gasUsed > (options.gasLimit ?? latestBlock.gasLimit)) {
				return yield* Effect.fail(new HandlerError({ message: "Transaction exceeds the block gas limit" }))
			}

			const stateBefore = yield* node.hostAdapter.mark()

			// 10. Commit the changes, transferred value included. A failed transaction changes only the sender.
			if (result.success) yield* commitExecution(node, result)

			// 11. Charge the sender. Success leaves a balance without the prepaid gas, so return that first.
			//     A contract sender can advance its own nonce further by creating contracts.
			const settled = yield* node.hostAdapter.getAccount(fromBytes)
			yield* node.hostAdapter.setAccount(fromBytes, {
				...settled,
				nonce: settled.nonce > txNonce ? settled.nonce : txNonce + 1n,
				balance: settled.balance + (result.success ? prepaidGas : 0n) - gasUsed * effectiveGasPrice,
			})

			// 12. Store transaction in pool as PENDING (no block info yet).
			//     Include receipt-relevant fields so mine() can create proper receipts.
			yield* node.txPool.addTransaction({
				hash: txHash,
				from: params.from.toLowerCase(),
				...(params.to !== undefined ? { to: params.to.toLowerCase() } : {}),
				value,
				gas: gasLimit,
				gasPrice: effectiveGasPrice,
				nonce: txNonce,
				data: params.data ?? "0x",
				gasUsed,
				effectiveGasPrice,
				status: result.success ? 1 : 0,
				stateBefore,
				type: envelope?.type ?? (params.maxFeePerGas !== undefined ? 2 : params.accessList ? 1 : 0),
				...(params.accessList ? { accessList: params.accessList } : {}),
				...(params.maxFeePerGas !== undefined
					? { maxFeePerGas: params.maxFeePerGas, maxPriorityFeePerGas: params.maxPriorityFeePerGas ?? 0n }
					: {}),
				...(envelope ? { envelope } : {}),
				...(result.reads ? { execution: { params: execution.params, reads: result.reads } } : {}),
				...(result.createdAddress ? { contractAddress: bytesToHex(result.createdAddress) } : {}),
				logs: (result.logs ?? []).map((log) => ({
					address: bytesToHex(log.address),
					topics: log.topics.map(bytesToHex),
					data: bytesToHex(log.data),
				})),
			})

			// 13. Auto-mine if in auto mode — mine(1) creates block, marks tx mined, creates receipt.
			if (options) {
				yield* mineConfiguredBlocks(node, 1, options)
			}

			return { hash: txHash } satisfies SendTransactionResult
		})
