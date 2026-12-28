import { Effect } from "effect"
import { Address } from "voltaire-effect"
import { bigintToBytes32, bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { ConversionError } from "../evm/errors.js"
import { frameBalances } from "../evm/host-adapter.js"
import { intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { BlockContext, ExecutionLog, StorageWrite } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { nextHeader } from "../node/mining.js"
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

/** EIP-170 runtime code size limit. */
const MAX_CODE_SIZE = 24_576

/** Gas charged per byte of deployed runtime code. */
const CODE_DEPOSIT_GAS_PER_BYTE = 200n

/** Outcome of running a transaction's EVM code (init code or a contract call). */
interface ExecutionOutcome {
	/** 1 on success, 0 on revert or exceptional halt. */
	readonly status: 0 | 1
	/** Execution gas, plus code-deposit gas for creates (excludes intrinsic gas). */
	readonly gasUsed: bigint
	/** Executing address: the CREATE address or the call target (lowercase 0x hex). */
	readonly address: string
	/** Runtime code to deploy. Empty for calls and failed creates. */
	readonly code: Uint8Array
	/** Storage writes to commit. Empty unless status is 1. */
	readonly storageWrites: readonly StorageWrite[]
	/** Emitted logs. Empty unless status is 1. */
	readonly logs: readonly ExecutionLog[]
}

/**
 * Run init code at the CREATE address, or the code at `to` with calldata.
 * Returns undefined for a call to an address without code.
 * Revert keeps the execution gas; any exceptional halt consumes all execution gas.
 */
const executeTransaction = (
	node: TevmNodeShape,
	tx: {
		readonly from: string
		readonly to?: string
		readonly nonce: bigint
		readonly data: Uint8Array
		readonly value: bigint
		readonly prepaidGas: bigint
		readonly gas: bigint
		readonly gasPrice: bigint
		readonly block: BlockContext
	},
): Effect.Effect<ExecutionOutcome | undefined, ConversionError> =>
	Effect.gen(function* () {
		const isCreate = tx.to === undefined
		let target: Uint8Array
		let bytecode: Uint8Array
		if (tx.to === undefined) {
			const sender = yield* Address.fromHex(tx.from).pipe(Effect.orDie)
			target = yield* Address.calculateCreateAddress(sender, tx.nonce).pipe(Effect.orDie)
			bytecode = tx.data
		} else {
			target = yield* safeHexToBytes(tx.to)
			bytecode = (yield* node.hostAdapter.getAccount(target)).code
			if (bytecode.length === 0) return undefined
		}
		const address = bytesToHex(target).toLowerCase()
		const halted: ExecutionOutcome = {
			status: 0,
			gasUsed: tx.gas,
			address,
			code: new Uint8Array(0),
			storageWrites: [],
			logs: [],
		}

		const frame = {
			bytecode,
			caller: yield* safeHexToBytes(tx.from),
			address: target,
			value: bigintToBytes32(tx.value),
			gas: tx.gas,
			gasPrice: tx.gasPrice,
			block: tx.block,
			...(isCreate ? {} : { calldata: tx.data }),
		}
		const result = yield* node.evm
			.executeAsync(frame, frameBalances(executionCallbacks(node), frame, tx.prepaidGas))
			.pipe(Effect.option)

		if (result._tag === "None") return halted
		const { success, output, gasUsed, storageWrites = [], logs = [] } = result.value
		if (!success) return { ...halted, gasUsed }

		const code = isCreate ? output : new Uint8Array(0)
		const total = gasUsed + BigInt(code.length) * CODE_DEPOSIT_GAS_PER_BYTE
		if (code.length > MAX_CODE_SIZE || code[0] === 0xef || total > tx.gas) return halted
		return { status: 1, gasUsed: total, address, code, storageWrites, logs }
	})

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Handler for eth_sendTransaction.
 *
 * Full validation pipeline:
 * 1. Get sender account
 * 2. Validate nonce (if explicit)
 * 3. Calculate effective gas price (EIP-1559)
 * 4. Validate maxFeePerGas >= baseFee
 * 5. Calculate intrinsic gas
 * 6. Validate gas >= intrinsic
 * 7. Validate balance >= value + gas * maxFeePerGas (worst-case reservation)
 * 8. Update sender (nonce = txNonce + 1, balance -= actualCost)
 * 9. Transfer value to recipient
 * 10. Store tx in pool as pending
 * 11. If auto-mine mode: mine(1) → creates block, marks mined, creates receipt
 * 12. Return deterministic tx hash
 */
export const sendTransactionHandler =
	(node: TevmNodeShape) =>
	(
		params: SendTransactionParams,
	): Effect.Effect<
		SendTransactionResult,
		| HandlerError
		| InsufficientBalanceError
		| NonceTooLowError
		| IntrinsicGasTooLowError
		| MaxFeePerGasTooLowError
		| ConversionError
		| NotImpersonatedError
	> =>
		Effect.gen(function* () {
			const fromBytes = yield* safeHexToBytes(params.from)

			// 0. Validate sender is authorized (known account or impersonated)
			const fromLower = params.from.toLowerCase()
			const isKnownAccount = node.accounts.some((a) => a.address.toLowerCase() === fromLower)
			const isImpersonated = node.impersonationManager.isImpersonated(fromLower)
			if (!isKnownAccount && !isImpersonated) {
				return yield* Effect.fail(new NotImpersonatedError({ address: params.from }))
			}

			const value = params.value ?? 0n
			const gasLimit = params.gas ?? DEFAULT_GAS
			const calldataBytes = params.data ? yield* safeHexToBytes(params.data) : new Uint8Array(0)
			const isCreate = params.to === undefined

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
			if (params.maxFeePerGas !== undefined && params.maxFeePerGas < baseFee) {
				return yield* Effect.fail(
					new MaxFeePerGasTooLowError({
						message: `maxFeePerGas (${params.maxFeePerGas}) < baseFee (${baseFee})`,
						maxFeePerGas: params.maxFeePerGas,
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
					isCreate,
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

			// 8. Compute tx hash (deterministic from sender + nonce)
			const txHash = computeTxHash(params.from, txNonce)

			// 9. Transfers to accounts without code use gasUsed = intrinsicGas.
			//    Creates run init code and deploy its RETURN output; calls run the code at `to`.
			const execution = yield* executeTransaction(node, {
				from: params.from,
				...(params.to !== undefined ? { to: params.to } : {}),
				nonce: txNonce,
				data: calldataBytes,
				value,
				gas: gasLimit - standard,
				prepaidGas: gasLimit * effectiveGasPrice,
				gasPrice: effectiveGasPrice,
				block: blockContext,
			})
			const standardGasUsed = standard + (execution?.gasUsed ?? 0n)
			const gasUsed = standardGasUsed < minimum ? minimum : standardGasUsed
			const succeeded = execution === undefined || execution.status === 1
			const transferred = succeeded ? value : 0n
			if (options && gasUsed > (options.gasLimit ?? latestBlock.gasLimit)) {
				return yield* Effect.fail(new HandlerError({ message: "Transaction exceeds the block gas limit" }))
			}

			// 10. Update sender: nonce = txNonce + 1, balance -= (value + gasUsed * effectiveGasPrice)
			const actualCost = transferred + gasUsed * effectiveGasPrice
			yield* node.hostAdapter.setAccount(fromBytes, {
				...senderAccount,
				nonce: txNonce + 1n,
				balance: senderAccount.balance - actualCost,
			})

			// 11. Transfer value to recipient (if not create, succeeded, and value > 0)
			if (params.to && succeeded && value > 0n) {
				const toBytes = yield* safeHexToBytes(params.to)
				const recipientAccount = yield* node.hostAdapter.getAccount(toBytes)
				yield* node.hostAdapter.setAccount(toBytes, {
					...recipientAccount,
					balance: recipientAccount.balance + value,
				})
			}
			const deployed = isCreate && execution?.status === 1 ? execution : undefined
			if (deployed) {
				const createdBytes = yield* safeHexToBytes(deployed.address)
				const created = yield* node.hostAdapter.getAccount(createdBytes)
				yield* node.hostAdapter.setAccount(createdBytes, {
					...created,
					nonce: 1n,
					balance: created.balance + value,
					code: deployed.code,
					// Same non-empty code marker as anvil_setCode
					codeHash: deployed.code.length > 0 ? new Uint8Array(32).fill(1) : new Uint8Array(32),
				})
			}

			// 11b. Commit storage writes from successful execution (the account exists by now).
			for (const write of execution?.storageWrites ?? []) {
				yield* node.hostAdapter.setStorage(write.address, write.slot, write.value).pipe(Effect.orDie)
			}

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
				status: execution?.status ?? 1,
				type: params.maxFeePerGas !== undefined ? 2 : 0,
				blockContext,
				...(deployed ? { contractAddress: deployed.address } : {}),
				logs: (execution?.logs ?? []).map((log) => ({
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
