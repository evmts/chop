// Signs with the keys of the node's development accounts.
// Signatures are deterministic (RFC 6979), so the same request gives the same bytes as on Anvil.

import { hash as keccak256 } from "@tevm/voltaire/Keccak256"
import { Effect } from "effect"
import type { TypedData } from "micro-eth-signer"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { AccessList } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import type { SignedEnvelope } from "../node/tx-pool.js"
import type { Authorization } from "./authorizations.js"
import { pendingContext } from "./blockContext.js"
import { chainIdHandler } from "./chainId.js"
import { HandlerError, UnknownSignerError } from "./errors.js"
import type { SendTransactionParams } from "./sendTransaction.js"

/** Default gas limit for transactions. */
export const DEFAULT_GAS = 10_000_000n

/** What the sender agrees to pay for each unit of gas. */
export type TransactionFees =
	{ readonly gasPrice: bigint } | { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint }

/** A transaction with every field that its signature covers, except the chain ID. */
export interface CompleteTransaction {
	readonly from: string
	readonly to?: string
	readonly nonce: bigint
	readonly gas: bigint
	readonly value: bigint
	readonly data: string
	readonly fees: TransactionFees
	/** Requested EIP-2718 type. Only tells type 1 without an access list from type 0. */
	readonly type?: number
	readonly accessList?: AccessList
	readonly authorizationList?: readonly Authorization[]
}

/** A transaction without a gas price is a fee-market one. By default it pays the base fee and its tip. */
export const transactionFees = (
	{
		type,
		gasPrice,
		maxFeePerGas,
		maxPriorityFeePerGas,
	}: Pick<SendTransactionParams, "type" | "gasPrice" | "maxFeePerGas" | "maxPriorityFeePerGas">,
	baseFee: bigint,
): TransactionFees => {
	const legacy = gasPrice !== undefined || type === 0 || type === 1
	if (legacy && maxFeePerGas === undefined && maxPriorityFeePerGas === undefined) {
		return { gasPrice: gasPrice ?? baseFee }
	}
	const tip = maxPriorityFeePerGas ?? 0n
	return { maxFeePerGas: maxFeePerGas ?? baseFee + tip, maxPriorityFeePerGas: tip }
}

const keyOf = (node: TevmNodeShape, address: string): string | undefined =>
	node.accounts.find((account) => account.address.toLowerCase() === address.toLowerCase())?.privateKey

const requireKey = (node: TevmNodeShape, address: string): Effect.Effect<string, UnknownSignerError> => {
	const key = keyOf(node, address)
	return key === undefined
		? Effect.fail(
				new UnknownSignerError({ message: `No private key for ${address}. Use an address from eth_accounts` }),
			)
		: Effect.succeed(key)
}

const signer = Effect.promise(() => import("micro-eth-signer"))

const attempt = <A>(what: string, sign: () => A): Effect.Effect<A, HandlerError> =>
	Effect.try({
		try: sign,
		catch: (cause) =>
			new HandlerError({ message: `Invalid ${what}: ${cause instanceof Error ? cause.message : cause}`, cause }),
	})

/**
 * Encode and sign a transaction. An impersonated sender has no key, so its transaction gets a zero signature and a
 * hash of its content and sender.
 */
export const signTransaction = (
	node: TevmNodeShape,
	tx: CompleteTransaction,
): Effect.Effect<SignedEnvelope, HandlerError> =>
	Effect.gen(function* () {
		const { Transaction } = yield* signer
		const { authorizationList } = tx
		if (authorizationList && (authorizationList.length === 0 || tx.to === undefined || "gasPrice" in tx.fees)) {
			return yield* Effect.fail(
				new HandlerError({
					message: "A set-code transaction needs a recipient, an authorization and no gasPrice",
				}),
			)
		}
		const chainId = yield* chainIdHandler(node)()
		const common = {
			chainId,
			nonce: tx.nonce,
			gasLimit: tx.gas,
			to: tx.to ?? "0x",
			value: tx.value,
			data: tx.data,
		}
		const accessList = (tx.accessList ?? []).map(({ address, storageKeys }) => ({
			address: bytesToHex(address),
			storageKeys: storageKeys.map(bytesToHex),
		}))
		const { fees } = tx
		const [type, unsigned] = yield* attempt("transaction", () => {
			const relaxed = { strict: false }
			if (!("gasPrice" in fees) && authorizationList) {
				const fields = { ...common, ...fees, accessList, authorizationList: [...authorizationList] }
				return [4, new Transaction("eip7702", fields, relaxed)] as const
			}
			if (!("gasPrice" in fees))
				return [2, new Transaction("eip1559", { ...common, ...fees, accessList }, relaxed)] as const
			if (tx.accessList || tx.type === 1) {
				return [1, new Transaction("eip2930", { ...common, ...fees, accessList }, relaxed)] as const
			}
			return [0, new Transaction("legacy", { ...common, ...fees }, relaxed)] as const
		})

		const key = keyOf(node, tx.from)
		if (key === undefined) {
			const content = unsigned.toBytes()
			const hash = bytesToHex(keccak256(new Uint8Array([...content, ...hexToBytes(tx.from)])))
			return { hash, type, chainId, signature: { v: 0n, r: 0n, s: 0n } }
		}
		return yield* attempt("transaction", () => {
			const signed = unsigned.signBy(key, false)
			const { r = 0n, s = 0n, yParity = 0 } = signed.raw
			// EIP-155 puts the chain ID in v. Later types sign it as a field.
			const v = type === 0 ? BigInt(yParity) + chainId * 2n + 35n : BigInt(yParity)
			return { hash: signed.hash, raw: signed.toHex(), type, chainId, signature: { v, r, s } }
		})
	})

/** Handler for eth_signTransaction. Fills in what the request leaves out, as eth_sendTransaction does. */
export const signTransactionHandler =
	(node: TevmNodeShape) =>
	(params: SendTransactionParams): Effect.Effect<string, HandlerError | UnknownSignerError> =>
		Effect.gen(function* () {
			yield* requireKey(node, params.from)
			const { baseFee } = yield* pendingContext(node)
			const account = yield* node.hostAdapter.getAccount(hexToBytes(params.from))
			const { raw = "0x" } = yield* signTransaction(node, {
				from: params.from,
				...(params.to === undefined ? {} : { to: params.to }),
				nonce: params.nonce ?? account.nonce,
				gas: params.gas ?? DEFAULT_GAS,
				value: params.value ?? 0n,
				data: params.data ?? "0x",
				fees: transactionFees(params, baseFee),
				...(params.type === undefined ? {} : { type: params.type }),
				...(params.accessList ? { accessList: params.accessList } : {}),
				...(params.authorizationList ? { authorizationList: params.authorizationList } : {}),
			})
			return raw
		})

/** Handler for personal_sign and eth_sign. The EIP-191 prefix keeps a signed message from being a transaction. */
export const signMessageHandler =
	(node: TevmNodeShape) =>
	(address: string, message: Uint8Array): Effect.Effect<string, UnknownSignerError> =>
		Effect.gen(function* () {
			const key = yield* requireKey(node, address)
			const { eip191Signer } = yield* signer
			return eip191Signer.sign(message, key, false)
		})

/** Handler for eth_signTypedData_v4 (EIP-712). */
export const signTypedDataHandler =
	(node: TevmNodeShape) =>
	(address: string, typed: unknown): Effect.Effect<string, HandlerError | UnknownSignerError> =>
		Effect.gen(function* () {
			const key = yield* requireKey(node, address)
			const { signTyped } = yield* signer
			// The library checks the shape of the request before it signs.
			return yield* attempt("typed data", () =>
				signTyped(typed as TypedData<Record<string, never>, string>, key, false),
			)
		})
