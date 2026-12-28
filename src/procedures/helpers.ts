// Shared helpers for JSON-RPC procedures — block serialization.

import { hash as keccak256 } from "@tevm/voltaire/Keccak256"
import type { Block } from "../blockchain/block-store.js"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { PoolTransaction, ReceiptLog, SignedEnvelope, TransactionReceipt } from "../node/tx-pool.js"
import { bigintToHex } from "./eth.js"

// ---------------------------------------------------------------------------
// Block serialization
// ---------------------------------------------------------------------------

/** Zero hash constant for fields we don't track. */
const ZERO_HASH = `0x${"00".repeat(32)}`

/** Zero address constant. */
const ZERO_ADDRESS = `0x${"00".repeat(20)}`

/**
 * Convert a Block to JSON-RPC block object format.
 *
 * When includeFullTxs is false, transactions is an array of hashes.
 * When true, transactions is an array of full transaction objects.
 *
 * @param fullTxs - The block's transactions. Their logs make up the bloom, so pass them for a list of hashes too.
 */
export const serializeBlock = (
	block: Block,
	includeFullTxs: boolean,
	fullTxs?: readonly PoolTransaction[],
): Record<string, unknown> => ({
	number: bigintToHex(block.number),
	hash: block.hash,
	parentHash: block.parentHash,
	nonce: "0x0000000000000000",
	sha3Uncles: ZERO_HASH,
	logsBloom: logsBloom((fullTxs ?? []).flatMap(({ logs = [] }) => logs)),
	transactionsRoot: ZERO_HASH,
	stateRoot: ZERO_HASH,
	receiptsRoot: ZERO_HASH,
	miner: block.coinbase ?? ZERO_ADDRESS,
	difficulty: "0x0",
	totalDifficulty: "0x0",
	extraData: "0x",
	size: "0x0",
	gasLimit: bigintToHex(block.gasLimit),
	gasUsed: bigintToHex(block.gasUsed),
	timestamp: bigintToHex(block.timestamp),
	transactions: includeFullTxs && fullTxs ? fullTxs.map(serializeTransaction) : (block.transactionHashes ?? []),
	uncles: [],
	baseFeePerGas: bigintToHex(block.baseFeePerGas),
	mixHash: ZERO_HASH,
})

// ---------------------------------------------------------------------------
// Transaction serialization
// ---------------------------------------------------------------------------

/**
 * Convert a PoolTransaction to JSON-RPC transaction object format.
 * All bigint fields are serialized as hex strings.
 */
export const serializeTransaction = (tx: PoolTransaction): Record<string, unknown> => ({
	hash: tx.hash,
	nonce: bigintToHex(tx.nonce),
	blockHash: tx.blockHash ?? null,
	blockNumber: tx.blockNumber !== undefined ? bigintToHex(tx.blockNumber) : null,
	transactionIndex: tx.transactionIndex !== undefined ? bigintToHex(BigInt(tx.transactionIndex)) : null,
	from: tx.from,
	to: tx.to ?? null,
	value: bigintToHex(tx.value),
	// Until a block fixes the price, Geth shows the most that the transaction would pay.
	gasPrice: bigintToHex(tx.blockHash === undefined ? (tx.maxFeePerGas ?? tx.gasPrice) : tx.gasPrice),
	gas: bigintToHex(tx.gas),
	...(tx.maxFeePerGas !== undefined ? { maxFeePerGas: bigintToHex(tx.maxFeePerGas) } : {}),
	...(tx.maxPriorityFeePerGas !== undefined ? { maxPriorityFeePerGas: bigintToHex(tx.maxPriorityFeePerGas) } : {}),
	input: tx.data,
	// Always present for the types that can have one. Foundry does not recognize the transaction without it.
	...(tx.accessList || tx.type
		? {
				accessList: (tx.accessList ?? []).map(({ address, storageKeys }) => ({
					address: bytesToHex(address),
					storageKeys: storageKeys.map(bytesToHex),
				})),
			}
		: {}),
	...(tx.authorizationList
		? {
				authorizationList: tx.authorizationList.map(({ chainId, address, nonce, yParity, r, s }) => ({
					...{ chainId: bigintToHex(chainId), address: address.toLowerCase(), nonce: bigintToHex(nonce) },
					...{ yParity: bigintToHex(BigInt(yParity)), r: bigintToHex(r), s: bigintToHex(s) },
				})),
			}
		: {}),
	...serializeEnvelope(tx.envelope),
	type: bigintToHex(BigInt(tx.type ?? 0)),
})

/** Signed fields of a transaction. The node does not sign what it sends itself, so those get zeros. */
const serializeEnvelope = (envelope: SignedEnvelope | undefined): Record<string, unknown> => {
	if (!envelope) return { v: "0x0", r: ZERO_HASH, s: ZERO_HASH }
	const { chainId, type, signature } = envelope
	return {
		v: bigintToHex(signature.v),
		r: bigintToHex(signature.r),
		s: bigintToHex(signature.s),
		...(chainId === undefined ? {} : { chainId: bigintToHex(chainId) }),
		...(type === 0 ? {} : { yParity: bigintToHex(signature.v) }),
	}
}

// ---------------------------------------------------------------------------
// Log serialization
// ---------------------------------------------------------------------------

/** Bloom filter of the addresses and topics in a receipt. Clients reject a receipt without one. */
export const logsBloom = (logs: readonly Pick<ReceiptLog, "address" | "topics">[]): string => {
	const bloom = new Uint8Array(256)
	for (const entry of logs.flatMap(({ address, topics }) => [address, ...topics])) {
		const hash = keccak256(hexToBytes(entry))
		// Three bits, each chosen by the low 11 bits of a two-byte group. Bit zero is the last bit of the filter.
		for (const i of [0, 2, 4]) {
			const bit = (((hash[i] ?? 0) << 8) | (hash[i + 1] ?? 0)) & 0x7ff
			const byte = 255 - (bit >> 3)
			bloom[byte] = (bloom[byte] ?? 0) | (1 << (bit & 7))
		}
	}
	return bytesToHex(bloom)
}

/**
 * Convert a ReceiptLog to JSON-RPC log object format.
 */
export const serializeLog = (log: ReceiptLog): Record<string, unknown> => ({
	address: log.address,
	topics: log.topics,
	data: log.data,
	blockNumber: bigintToHex(log.blockNumber),
	transactionHash: log.transactionHash,
	transactionIndex: bigintToHex(BigInt(log.transactionIndex)),
	blockHash: log.blockHash,
	logIndex: bigintToHex(BigInt(log.logIndex)),
	removed: log.removed,
})

/** Convert a receipt to JSON-RPC receipt object format. */
export const serializeReceipt = (receipt: TransactionReceipt): Record<string, unknown> => ({
	transactionHash: receipt.transactionHash,
	transactionIndex: bigintToHex(BigInt(receipt.transactionIndex)),
	blockHash: receipt.blockHash,
	blockNumber: bigintToHex(receipt.blockNumber),
	from: receipt.from,
	to: receipt.to,
	cumulativeGasUsed: bigintToHex(receipt.cumulativeGasUsed),
	gasUsed: bigintToHex(receipt.gasUsed),
	contractAddress: receipt.contractAddress,
	logs: receipt.logs.map(serializeLog),
	logsBloom: logsBloom(receipt.logs),
	status: bigintToHex(BigInt(receipt.status)),
	effectiveGasPrice: bigintToHex(receipt.effectiveGasPrice),
	type: bigintToHex(BigInt(receipt.type)),
})
