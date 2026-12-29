import { Effect } from "effect"
import { bigintToBytes32, bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { ConversionError } from "../evm/errors.js"
import { intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { AccessList, BlockContext, ExecuteParams, ExecuteResult, HostCallbacks } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { nextHeader } from "../node/mining.js"
import type { PoolTransaction, SignedEnvelope } from "../node/tx-pool.js"
import {
	type Authorization,
	type Delegations,
	delegate,
	delegatedHost,
	NO_DELEGATIONS,
	warmList,
} from "./authorizations.js"
import { contextFor, executionCallbacks } from "./blockContext.js"
import {
	HandlerError,
	InsufficientBalanceError,
	IntrinsicGasTooLowError,
	type InvalidTransactionError,
	MaxFeePerGasTooLowError,
	NonceTooLowError,
	NotImpersonatedError,
	TransactionRejectedError,
} from "./errors.js"
import { configuredBlockOptions, mineConfiguredBlocks } from "./mine.js"
import { DEFAULT_GAS, signTransaction, type TransactionFees, transactionFees } from "./signing.js"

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
	/** EIP-2718 type: 0, 1, 2 or 4. Defaults to 4 with authorizations, to 2 without a gas price, to 1 with an access list and to 0 otherwise. */
	readonly type?: number
	/** Max fee per gas (EIP-1559). Defaults to the base fee and the priority fee. */
	readonly maxFeePerGas?: bigint
	/** Max priority fee per gas (EIP-1559). Defaults to 0. */
	readonly maxPriorityFeePerGas?: bigint
	/** Legacy gas price. Used if no EIP-1559 fee is set. */
	readonly gasPrice?: bigint
	/** Explicit nonce. If omitted, uses account's current nonce. A later one waits in the pool. */
	readonly nonce?: bigint
	/** Calldata (0x-prefixed hex). */
	readonly data?: string
	/** Accounts and storage slots that start warm (EIP-2930). */
	readonly accessList?: AccessList
	/** Signed delegations (EIP-7702). Makes this a type 4 transaction. */
	readonly authorizationList?: readonly Authorization[]
}

/** Result of a successful sendTransaction. */
export interface SendTransactionResult {
	/** Transaction hash (0x-prefixed, 32 bytes). */
	readonly hash: string
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Price of a unit of gas: the base fee and the tip, up to the cap. A legacy transaction pays its whole gas price. */
export const effectivePrice = (fees: TransactionFees, baseFee: bigint): bigint => {
	if ("gasPrice" in fees) return fees.gasPrice
	const wanted = baseFee + fees.maxPriorityFeePerGas
	return fees.maxFeePerGas < wanted ? fees.maxFeePerGas : wanted
}

/**
 * Wrap hexToBytes in Effect.try so ConversionError becomes a typed failure
 * rather than a thrown defect inside Effect.gen.
 */
export const safeHexToBytes = (hex: string): Effect.Effect<Uint8Array, ConversionError> =>
	Effect.try({
		try: () => hexToBytes(hex),
		catch: (e) => e as ConversionError,
	})

/**
 * Run a transaction. A create runs its data as init code at the CREATE address. A call runs
 * the code or precompile at `to`, and is a plain transfer when there is neither.
 * REVERT keeps the unspent gas. Any other halt consumes it all.
 */
export const executeTransaction = (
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
		readonly delegations: Delegations
		readonly recordCalls?: boolean
	},
	/** State to run on. Defaults to the current state. */
	host: HostCallbacks = executionCallbacks(node),
) =>
	Effect.gen(function* () {
		const { from, to, data, value, delegations, ...rest } = tx
		const params: ExecuteParams = {
			...rest,
			...warmList(tx.accessList, delegations),
			caller: from,
			value: bigintToBytes32(value),
			...(to === undefined ? { create: true, bytecode: data } : { address: yield* safeHexToBytes(to), calldata: data }),
		}
		const result = yield* node.evm
			.executeAsync(params, delegatedHost(host, delegations))
			.pipe(Effect.mapError((cause) => new HandlerError({ message: cause.message, cause })))
		// A failed execution returns no refund of its own, but keeps the one for its delegations.
		return { params, result: { ...result, refund: (result.refund ?? 0n) + delegations.refund } }
	})

/** Code fields of an account, with the marker for code that anvil_setCode also uses. */
const codeFields = (code: Uint8Array) => ({ code, codeHash: new Uint8Array(32).fill(code.length > 0 ? 1 : 0) })

/** Persist delegations. The sender has also used the nonce of the transaction by then. */
const commitDelegations = (node: TevmNodeShape, { accounts }: Delegations, sender: string): Effect.Effect<void> =>
	Effect.forEach(
		accounts,
		([address, { after }]) =>
			Effect.gen(function* () {
				const bytes = hexToBytes(address)
				const account = yield* node.hostAdapter.getAccount(bytes)
				const nonce = after.nonce + (address === sender.toLowerCase() ? 1n : 0n)
				yield* node.hostAdapter.setAccount(bytes, { ...account, nonce, ...codeFields(after.code) })
			}),
		{ discard: true },
	)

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
				...(code ? codeFields(code) : {}),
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
	| TransactionRejectedError
	| InvalidTransactionError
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

/** Run a transaction whose sender is already authorized, then the queued ones that waited for it. */
export const runTransaction =
	(node: TevmNodeShape) =>
	(params: SendTransactionParams, signed?: SignedEnvelope): Effect.Effect<SendTransactionResult, TransactionError> =>
		Effect.gen(function* () {
			const sent = yield* runOrQueue(node)(params, signed)
			const from = params.from.toLowerCase()
			for (;;) {
				const { nonce } = yield* node.hostAdapter.getAccount(yield* safeHexToBytes(from))
				const next = yield* node.txPool.takeQueued(from, nonce)
				if (!next) return sent
				const { gasPrice, maxFeePerGas, envelope, ...rest } = next
				// Its sender got a hash long ago. If it no longer passes the checks, it is gone.
				const fees = maxFeePerGas === undefined ? { gasPrice } : { maxFeePerGas }
				yield* Effect.ignore(runOrQueue(node)({ ...rest, ...fees }, envelope))
			}
		})

/**
 * Run a transaction, or queue it if its nonce is not yet due.
 *
 * Full validation pipeline:
 * 1. Get sender account
 * 2. Validate nonce (if explicit)
 * 3. Calculate effective gas price (EIP-1559)
 * 4. Validate maxFeePerGas >= baseFee
 * 5. Calculate intrinsic gas
 * 6. Validate gas >= intrinsic
 * 7. Validate balance >= value + gas * maxFeePerGas (worst-case reservation)
 * 8. Sign, unless the caller did. Queue a transaction with a later nonce and stop here
 * 9. Execute, then apply refunds and the calldata floor
 * 10. Commit the state changes of a successful execution
 * 11. Charge the sender and advance its nonce
 * 12. Store tx in pool as pending
 * 13. If auto-mine mode: mine(1) → creates block, marks mined, creates receipt
 */
const runOrQueue =
	(node: TevmNodeShape) =>
	(params: SendTransactionParams, signed?: SignedEnvelope): Effect.Effect<SendTransactionResult, TransactionError> =>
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
			const fees = transactionFees(params, baseFee)
			const maxFeePerGas = "maxFeePerGas" in fees ? fees.maxFeePerGas : signed ? fees.gasPrice : undefined
			if ("maxFeePerGas" in fees && fees.maxPriorityFeePerGas > fees.maxFeePerGas) {
				return yield* Effect.fail(
					new TransactionRejectedError({ message: "max priority fee per gas higher than max fee per gas" }),
				)
			}
			if (maxFeePerGas !== undefined && maxFeePerGas < baseFee) {
				return yield* Effect.fail(
					new MaxFeePerGasTooLowError({
						message: `max fee per gas less than block base fee: maxFeePerGas ${maxFeePerGas}, baseFee ${baseFee}`,
						maxFeePerGas,
						baseFee,
					}),
				)
			}

			const effectiveGasPrice = effectivePrice(fees, baseFee)

			// 5. Calculate intrinsic gas
			const { standard, floor, minimum } = intrinsicGasCosts(
				{
					data: calldataBytes,
					isCreate: params.to === undefined,
					...(params.accessList ? { accessList: params.accessList } : {}),
					authorizationCount: params.authorizationList?.length ?? 0,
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
				return yield* Effect.fail(new TransactionRejectedError({ message: "exceeds block gas limit" }))
			}

			// 7. Validate balance >= value + gas * maxGasPrice (worst-case reservation)
			//    For EIP-1559: reserve gasLimit * maxFeePerGas (not effectiveGasPrice)
			//    For legacy: reserve gasLimit * gasPrice
			const maxGasPrice = "gasPrice" in fees ? fees.gasPrice : fees.maxFeePerGas
			const maxCost = value + gasLimit * maxGasPrice
			if (senderAccount.balance < maxCost) {
				return yield* Effect.fail(
					new InsufficientBalanceError({
						message: `insufficient funds for gas * price + value: have ${senderAccount.balance}, want ${maxCost}`,
						required: maxCost,
						available: senderAccount.balance,
					}),
				)
			}

			// 8. Sign with the sender's development key
			const envelope =
				signed ??
				(yield* signTransaction(node, {
					from: params.from,
					...(params.to === undefined ? {} : { to: params.to }),
					nonce: txNonce,
					gas: gasLimit,
					value,
					data: params.data ?? "0x",
					fees,
					...(params.type === undefined ? {} : { type: params.type }),
					...(params.accessList ? { accessList: params.accessList } : {}),
					...(params.authorizationList ? { authorizationList: params.authorizationList } : {}),
				}))
			const txHash = envelope.hash
			const stored: PoolTransaction = {
				hash: txHash,
				from: params.from.toLowerCase(),
				...(params.to !== undefined ? { to: params.to.toLowerCase() } : {}),
				value,
				gas: gasLimit,
				gasPrice: effectiveGasPrice,
				nonce: txNonce,
				data: params.data ?? "0x",
				type: envelope.type,
				...(params.accessList ? { accessList: params.accessList } : {}),
				...(params.authorizationList ? { authorizationList: params.authorizationList } : {}),
				...("maxFeePerGas" in fees ? fees : {}),
				envelope,
			}
			if (txNonce > senderAccount.nonce) {
				yield* node.txPool.queueTransaction(stored)
				return { hash: txHash }
			}

			// 9. Run the transaction against current state. Nothing is stored yet.
			const delegations = params.authorizationList
				? yield* delegate(executionCallbacks(node), {
						list: params.authorizationList,
						chainId: blockContext.chainId,
						sender: params.from,
					}).pipe(Effect.mapError((cause) => new HandlerError({ message: cause.message, cause })))
				: NO_DELEGATIONS
			const prepaidGas = gasLimit * effectiveGasPrice
			const execution = yield* executeTransaction(node, {
				from: fromBytes,
				...(params.to !== undefined ? { to: params.to } : {}),
				// A sender that also delegates has used another nonce for that.
				nonce: delegations.accounts.get(params.from.toLowerCase())?.after.nonce ?? txNonce,
				data: calldataBytes,
				value,
				gas: gasLimit - standard,
				prepaidGas,
				gasPrice: effectiveGasPrice,
				block: blockContext,
				...(params.accessList ? { accessList: params.accessList } : {}),
				delegations,
			})
			const { result } = execution
			const spentGas = standard + result.gasUsed
			// EIP-3529 caps the refund at a fifth of the gas spent. The calldata floor applies after it.
			const refund = result.refund ?? 0n
			const standardGasUsed = spentGas - (refund < spentGas / 5n ? refund : spentGas / 5n)
			const gasUsed = standardGasUsed < floor ? floor : standardGasUsed
			if (options && gasUsed > (options.gasLimit ?? latestBlock.gasLimit)) {
				return yield* Effect.fail(new TransactionRejectedError({ message: "exceeds block gas limit" }))
			}

			const stateBefore = yield* node.hostAdapter.mark()

			// 10. Commit the changes, transferred value included. A failed transaction changes only the sender and
			//     the accounts that delegate.
			yield* commitDelegations(node, delegations, params.from)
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
				...stored,
				gasUsed,
				effectiveGasPrice,
				status: result.success ? 1 : 0,
				stateBefore,
				...(result.reads
					? {
							execution: {
								params: execution.params,
								reads: result.reads,
								...(delegations.accounts.size > 0 ? { delegated: delegations.accounts } : {}),
							},
						}
					: {}),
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
