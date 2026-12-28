import { Effect } from "effect"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { TevmNodeShape } from "../node/index.js"
import type { SignedEnvelope } from "../node/tx-pool.js"
import { chainIdHandler } from "./chainId.js"
import { InvalidTransactionError } from "./errors.js"
import {
	runTransaction,
	type SendTransactionParams,
	type SendTransactionResult,
	type TransactionError,
} from "./sendTransaction.js"

/** Half the order of secp256k1. EIP-2 rejects a larger s, because negating s signs the same content under a second hash. */
const MAX_S = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

const invalid = (message: string, cause?: unknown) =>
	new InvalidTransactionError({ message, ...(cause ? { cause } : {}) })

type Decoded = { readonly params: SendTransactionParams; readonly envelope: SignedEnvelope }
type Decode = <A>(read: () => A) => Effect.Effect<A, InvalidTransactionError>

/** Decode an EIP-7702 transaction, which Voltaire cannot read. */
const decodeSetCode = (bytes: Uint8Array, decode: Decode): Effect.Effect<Decoded, InvalidTransactionError> =>
	Effect.gen(function* () {
		const { Transaction } = yield* Effect.promise(() => import("micro-eth-signer"))
		const tx = yield* decode(() => Transaction.fromBytes(bytes) as InstanceType<typeof Transaction<"eip7702">>)
		if (tx.toHex() !== bytesToHex(bytes)) {
			return yield* Effect.fail(invalid("Invalid signed transaction: not in canonical form"))
		}
		const { to, nonce, gasLimit: gas, value, data, maxFeePerGas, maxPriorityFeePerGas, chainId } = tx.raw
		const { accessList, authorizationList, r = 0n, s = 0n, yParity = 0 } = tx.raw
		// The sender check also rejects a high s.
		const from = (yield* decode(() => tx.sender)).toLowerCase()
		if (authorizationList.length === 0) {
			return yield* Effect.fail(invalid("Invalid signed transaction: no authorization"))
		}
		return {
			params: {
				...{ from, to: to.toLowerCase(), nonce, gas, value, data, maxFeePerGas, maxPriorityFeePerGas },
				accessList: accessList.map(({ address, storageKeys }) => ({
					address: hexToBytes(address),
					storageKeys: storageKeys.map(hexToBytes),
				})),
				authorizationList,
			},
			envelope: { hash: tx.hash, raw: tx.toHex(), type: 4, chainId, signature: { r, s, v: BigInt(yParity) } },
		}
	})

/** Decode a signed transaction of any type but blob and recover its sender. */
export const decodeSignedTransaction = (raw: string): Effect.Effect<Decoded, InvalidTransactionError> =>
	Effect.gen(function* () {
		const { deserialize, getSender, hash, serialize } = yield* Effect.promise(
			() => import("@tevm/voltaire/Transaction"),
		)
		const decode: Decode = (read) =>
			Effect.try({
				try: read,
				catch: (cause) =>
					invalid(
						`Invalid signed transaction: ${String(cause instanceof Error ? cause.message : cause).split("\n")[0]}`,
						cause,
					),
			})

		const bytes = yield* decode(() => hexToBytes(raw))
		if (bytes[0] === 3) return yield* Effect.fail(invalid("Blob (type 3) transactions are not supported"))
		if (bytes[0] === 4) return yield* decodeSetCode(bytes, decode)
		const tx = yield* decode(() => deserialize(bytes))
		// Other bytes for the same content, such as a trailing suffix, would give it a second hash.
		if (bytesToHex(yield* decode(() => serialize(tx))) !== bytesToHex(bytes)) {
			return yield* Effect.fail(invalid("Invalid signed transaction: not in canonical form"))
		}
		const signature = { r: BigInt(bytesToHex(tx.r)), s: BigInt(bytesToHex(tx.s)) }
		if (signature.s > MAX_S) return yield* Effect.fail(invalid("Invalid signed transaction: signature s is too high"))
		const from = bytesToHex(yield* decode(() => getSender(tx)))

		const common = {
			from,
			nonce: tx.nonce,
			gas: tx.gasLimit,
			value: tx.value,
			data: bytesToHex(tx.data),
			...(tx.to ? { to: bytesToHex(tx.to) } : {}),
		}
		const envelope = { hash: bytesToHex(hash(tx)), raw: bytesToHex(bytes), type: tx.type as number }
		if ("v" in tx) {
			// EIP-155 puts the chain ID in v. Signatures from before it use 27 or 28 and are valid on every chain.
			const chainId = tx.v >= 35n ? (tx.v - 35n) / 2n : undefined
			return {
				params: { ...common, gasPrice: tx.gasPrice },
				envelope: {
					...envelope,
					signature: { ...signature, v: tx.v },
					...(chainId === undefined ? {} : { chainId }),
				},
			}
		}
		const typed = { ...common, accessList: tx.accessList }
		const signed = { ...envelope, chainId: tx.chainId, signature: { ...signature, v: BigInt(tx.yParity) } }
		if ("gasPrice" in tx) return { params: { ...typed, gasPrice: tx.gasPrice }, envelope: signed }
		const { maxFeePerGas, maxPriorityFeePerGas } = tx
		return { params: { ...typed, maxFeePerGas, maxPriorityFeePerGas }, envelope: signed }
	})

/**
 * Handler for eth_sendRawTransaction. The signature authorizes the sender, so any funded account can send.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes the signed bytes as hex and returns the transaction hash.
 */
export const sendRawTransactionHandler =
	(node: TevmNodeShape) =>
	(raw: string): Effect.Effect<SendTransactionResult, TransactionError> =>
		Effect.gen(function* () {
			const { params, envelope } = yield* decodeSignedTransaction(raw)
			const chainId = yield* chainIdHandler(node)()
			if (envelope.chainId !== undefined && envelope.chainId !== chainId) {
				return yield* Effect.fail(
					invalid(`Transaction is for chain ${envelope.chainId}, but this node runs chain ${chainId}`),
				)
			}
			return yield* runTransaction(node)(params, envelope)
		})
