import { Effect } from "effect"
import { addressHex, byteData, unsigned } from "../evm/conversions.js"
import type { TevmNodeShape } from "../node/index.js"
import { parseAccessList } from "../node/transaction.js"
import { InvalidParamsError } from "./errors.js"

export const booleanParam = (value: unknown) => {
	if (typeof value !== "boolean") throw new InvalidParamsError({ message: "Expected boolean" })
	return value
}

export const blockHeight = (tag: unknown, head: bigint) => {
	if (tag === "latest" || tag === "pending" || tag === undefined) return head
	return tag === "earliest" ? 0n : unsigned(tag)
}

// This devnet retains block metadata but has no arbitrary historical state trie.
export const requireCurrent = (node: TevmNodeShape, tag: unknown) =>
	Effect.gen(function* () {
		if (tag === undefined || tag === "latest") return
		const head = yield* node.blockchain.getHeadBlockNumber().pipe(Effect.orDie)
		if (tag === "pending" || blockHeight(tag, head) !== head) {
			return yield* Effect.fail(new InvalidParamsError({ message: "Only current head state is available" }))
		}
	})

export const transactionParams = (raw: unknown) => {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new InvalidParamsError({ message: "Expected transaction object" })
	const tx = raw as Record<string, unknown>
	const data = tx.data !== undefined ? byteData(tx.data) : undefined
	const input = tx.input !== undefined ? byteData(tx.input) : undefined
	if (data !== undefined && input !== undefined && data !== input) {
		throw new InvalidParamsError({ message: "Conflicting input and data" })
	}
	const type = tx.type === undefined ? undefined : Number(unsigned(tx.type))
	if (
		(type !== undefined && type > 2) ||
		tx.authorizationList !== undefined ||
		tx.blobVersionedHashes !== undefined ||
		tx.maxFeePerBlobGas !== undefined ||
		tx.blobs !== undefined
	) {
		throw new InvalidParamsError({ message: "Unsupported transaction type" })
	}
	return {
		...(tx.from !== undefined ? { from: addressHex(tx.from) } : {}),
		...(tx.to !== undefined && tx.to !== null ? { to: addressHex(tx.to) } : {}),
		...(input !== undefined || data !== undefined ? { data: (input ?? data)! } : {}),
		...(tx.value !== undefined ? { value: unsigned(tx.value) } : {}),
		...(tx.gas !== undefined ? { gas: unsigned(tx.gas) } : {}),
		...(tx.gasPrice !== undefined ? { gasPrice: unsigned(tx.gasPrice) } : {}),
		...(tx.maxFeePerGas !== undefined ? { maxFeePerGas: unsigned(tx.maxFeePerGas) } : {}),
		...(tx.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: unsigned(tx.maxPriorityFeePerGas) } : {}),
		...(tx.nonce !== undefined ? { nonce: unsigned(tx.nonce) } : {}),
		...(tx.accessList !== undefined ? { accessList: parseAccessList(tx.accessList) } : {}),
		...(type !== undefined ? { type } : {}),
	}
}
