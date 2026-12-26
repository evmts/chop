import { hashString } from "@tevm/voltaire/Keccak256"
import { Effect, Ref } from "effect"
import { addressHex, bytesToHex, hexToBytes, unsigned } from "../evm/conversions.js"
import { ConversionError } from "../evm/errors.js"
import type { AccessListEntry } from "../evm/intrinsic-gas.js"
import type { TevmNodeShape } from "../node/index.js"
import { effectivePrice, prepare } from "../node/transaction.js"
import type { PoolTransaction } from "../node/tx-pool.js"
import {
	InsufficientBalanceError,
	IntrinsicGasTooLowError,
	MaxFeePerGasTooLowError,
	NonceTooLowError,
	NotImpersonatedError,
} from "./errors.js"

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
	readonly accessList?: readonly AccessListEntry[]
	readonly type?: number
}

/** Result of a successful sendTransaction. */
export interface SendTransactionResult {
	/** Transaction hash (0x-prefixed, 32 bytes). */
	readonly hash: string
}

// ---------------------------------------------------------------------------
// Admission reserves pending nonces. Only the miner settles state.
// ---------------------------------------------------------------------------

export const sendTransactionHandler =
	(node: TevmNodeShape) =>
	(
		params: SendTransactionParams,
	): Effect.Effect<
		SendTransactionResult,
		| InsufficientBalanceError
		| NonceTooLowError
		| IntrinsicGasTooLowError
		| MaxFeePerGasTooLowError
		| ConversionError
		| NotImpersonatedError
	> =>
		node.exclusive(
			Effect.gen(function* () {
				const prepared = yield* Effect.try({
					try: () => {
						const from = addressHex(params.from)
						const dynamic = params.maxFeePerGas !== undefined || params.maxPriorityFeePerGas !== undefined
						const type = params.type ?? (dynamic ? 2 : params.accessList ? 1 : 0)
						if (
							![0, 1, 2].includes(type) ||
							(type === 0 && params.accessList) ||
							(type !== 2 && dynamic) ||
							(type === 2 && params.gasPrice !== undefined)
						) {
							throw new ConversionError({ message: "Incompatible transaction type or fee fields" })
						}
						for (const value of [params.nonce, params.maxFeePerGas, params.maxPriorityFeePerGas, params.gasPrice]) {
							if (value !== undefined) unsigned(value)
						}
						return { from, type, ...prepare(node, params) }
					},
					catch: (error) => error as ConversionError,
				})
				const { from, type, gas, minimum, value, accessList } = prepared
				if (
					!node.accounts.some((a) => a.address.toLowerCase() === from) &&
					!node.impersonationManager.isImpersonated(from)
				) {
					return yield* Effect.fail(new NotImpersonatedError({ address: params.from }))
				}
				const sender = yield* node.hostAdapter.getAccount(hexToBytes(from))
				const pending = (yield* node.txPool.getPendingTransactions()).filter((tx) => tx.from === from)
				let nonce = sender.nonce
				while (pending.some((tx) => tx.nonce === nonce)) nonce++
				if (params.nonce !== undefined && params.nonce < nonce) {
					return yield* Effect.fail(
						new NonceTooLowError({
							message: `nonce too low: expected ${nonce}, got ${params.nonce}`,
							expected: nonce,
							actual: params.nonce,
						}),
					)
				}
				if (params.nonce !== undefined && params.nonce > nonce) {
					return yield* Effect.fail(new ConversionError({ message: `nonce gap: expected ${nonce}` }))
				}
				const head = yield* node.blockchain.getHead().pipe(Effect.orDie)
				const baseFee = (yield* Ref.get(node.nodeConfig.nextBlockBaseFeePerGas)) ?? head.baseFeePerGas
				const floor = yield* Ref.get(node.nodeConfig.minGasPrice)
				const cap = params.maxFeePerGas ?? params.gasPrice ?? baseFee
				const tip = params.maxPriorityFeePerGas ?? 0n
				if (tip > cap) return yield* Effect.fail(new ConversionError({ message: "Priority fee exceeds max fee" }))
				const fields = {
					from,
					nonce,
					gas,
					value,
					type,
					data: bytesToHex(prepared.data),
					...(params.to !== undefined ? { to: params.to.toLowerCase() } : {}),
					...(accessList ? { accessList } : {}),
					...(type === 2 ? { maxFeePerGas: cap, maxPriorityFeePerGas: tip } : { gasPrice: cap }),
				}
				const identity = JSON.stringify([node.chainId, fields], (_, v) => (typeof v === "bigint" ? v.toString() : v))
				const hash = bytesToHex(hashString(identity))
				const tx: PoolTransaction = { ...fields, gasPrice: cap, hash }
				const price = effectivePrice(tx, baseFee)
				if (price < baseFee || price < floor) {
					return yield* Effect.fail(
						new MaxFeePerGasTooLowError({
							message: `maxFeePerGas (${cap}) below baseFee (${baseFee}) or minimum (${floor})`,
							maxFeePerGas: cap,
							baseFee,
						}),
					)
				}
				if (gas < minimum) {
					return yield* Effect.fail(
						new IntrinsicGasTooLowError({
							message: `intrinsic gas too low: need ${minimum}, got ${gas}`,
							required: minimum,
							provided: gas,
						}),
					)
				}
				const required = pending.reduce(
					(sum, item) => sum + item.value + item.gas * (item.maxFeePerGas ?? item.gasPrice),
					value + gas * cap,
				)
				if (sender.balance < required) {
					return yield* Effect.fail(
						new InsufficientBalanceError({
							message: `insufficient balance: need ${required}, have ${sender.balance}`,
							required,
							available: sender.balance,
						}),
					)
				}
				if ((yield* Effect.option(node.txPool.getTransaction(hash)))._tag === "Some") {
					return yield* Effect.fail(new ConversionError({ message: "Transaction already known" }))
				}
				yield* node.txPool.addTransaction({ ...tx, gasPrice: price })
				if ((yield* node.mining.getMode()) === "auto") {
					yield* node.mining.mine().pipe(Effect.onError(() => node.txPool.dropTransaction(hash).pipe(Effect.ignore)))
				}
				node.filterManager.admitted(hash)
				return { hash }
			}),
		)
