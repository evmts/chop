import { Effect } from "effect"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { TevmNodeShape } from "../node/index.js"
import type { SignedEnvelope } from "../node/tx-pool.js"
import { chainIdHandler } from "./chainId.js"
import { HandlerError } from "./errors.js"
import {
	runTransaction,
	type SendTransactionParams,
	type SendTransactionResult,
	type TransactionError,
} from "./sendTransaction.js"

/** Half the order of secp256k1. EIP-2 rejects a larger s, because negating s signs the same content under a second hash. */
const MAX_S = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

const invalid = (message: string, cause?: unknown) => new HandlerError({ message, ...(cause ? { cause } : {}) })

/** Decode a signed legacy, access-list or fee-market transaction and recover its sender. */
export const decodeSignedTransaction = (
	raw: string,
): Effect.Effect<{ readonly params: SendTransactionParams; readonly envelope: SignedEnvelope }, HandlerError> =>
	Effect.gen(function* () {
		const { deserialize, getSender, hash, serialize } = yield* Effect.promise(
			() => import("@tevm/voltaire/Transaction"),
		)
		const decode = <A>(read: () => A) =>
			Effect.try({
				try: read,
				catch: (cause) =>
					invalid(`Invalid signed transaction: ${cause instanceof Error ? cause.message : cause}`, cause),
			})

		const bytes = yield* decode(() => hexToBytes(raw))
		if (bytes[0] === 3 || bytes[0] === 4) {
			const kind = bytes[0] === 3 ? "Blob (type 3)" : "Set-code (type 4)"
			return yield* Effect.fail(invalid(`${kind} transactions are not supported`))
		}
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
		const envelope = { hash: bytesToHex(hash(tx)), type: tx.type as number }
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
		if (maxPriorityFeePerGas > maxFeePerGas) {
			return yield* Effect.fail(invalid("maxPriorityFeePerGas is higher than maxFeePerGas"))
		}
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
