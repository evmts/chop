import { Effect } from "effect"
import type { TevmNodeShape } from "../node/index.js"
import type { ReceiptLog } from "../node/tx-pool.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for getLogsHandler. */
export interface GetLogsParams {
	/** Start block (hex number or "latest"/"earliest"). */
	readonly fromBlock?: string
	/** End block (hex number or "latest"/"earliest"). */
	readonly toBlock?: string
	/** Filter by contract address(es). */
	readonly address?: string | readonly string[]
	/** Filter by topics. */
	readonly topics?: readonly (string | readonly string[] | null)[]
	/** Filter by specific block hash (mutually exclusive with fromBlock/toBlock). */
	readonly blockHash?: string
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Local blocks are immediately safe and final, as in getBlockByNumber.
 * Pass an undefined head for an installed upper bound that moves with the chain. */
export const logFilterBound = (tag: unknown, latest: bigint | undefined, earliest: bigint) => {
	if (tag === undefined || tag === null) return undefined
	if (tag === "latest" || tag === "pending" || tag === "safe" || tag === "finalized") return latest
	if (tag === "earliest") return earliest
	if (typeof tag === "string" && tag.trim() === "") throw new RangeError("Empty filter block tag")
	const number = BigInt(tag as string)
	if (number < 0n) throw new RangeError("Negative filter block number")
	return number
}

/** Check if a log matches the address filter. */
const matchesAddress = (log: ReceiptLog, address?: string | readonly string[]): boolean => {
	if (!address) return true
	if (typeof address === "string") return log.address.toLowerCase() === address.toLowerCase()
	return address.some((a) => log.address.toLowerCase() === a.toLowerCase())
}

/** Check if a log matches the topics filter. */
const matchesTopics = (log: ReceiptLog, topics?: readonly (string | readonly string[] | null)[]): boolean => {
	if (!topics) return true
	// Even a wildcard requires a topic at this position.
	if (topics.length > log.topics.length) return false
	for (let i = 0; i < topics.length; i++) {
		const filter = topics[i]
		if (filter == null || (Array.isArray(filter) && filter.length === 0)) continue
		const logTopic = log.topics[i]
		if (!logTopic) return false
		if (typeof filter === "string") {
			if (logTopic.toLowerCase() !== filter.toLowerCase()) return false
		} else {
			if (!filter.some((f) => logTopic.toLowerCase() === f.toLowerCase())) return false
		}
	}
	return true
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Handler for eth_getLogs.
 *
 * Iterates blocks in range and collects matching logs from receipts.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns matching logs.
 */
export const getLogsHandler =
	(node: TevmNodeShape) =>
	(params: GetLogsParams): Effect.Effect<readonly ReceiptLog[]> =>
		Effect.gen(function* () {
			// Resolve block range
			const head = yield* node.blockchain.getHead().pipe(
				Effect.catchTag("GenesisError", () =>
					Effect.succeed({
						hash: `0x${"00".repeat(32)}`,
						parentHash: `0x${"00".repeat(32)}`,
						number: 0n,
						timestamp: 0n,
						gasLimit: 30_000_000n,
						gasUsed: 0n,
						baseFeePerGas: 1_000_000_000n,
					} satisfies import("../blockchain/block-store.js").Block),
				),
			)

			let fromBlockNum: bigint
			let toBlockNum: bigint

			if (params.blockHash) {
				// If blockHash is specified, we only look at that block
				const block = yield* node.blockchain
					.getBlock(params.blockHash)
					.pipe(Effect.catchTag("BlockNotFoundError", () => Effect.succeed(null)))
				if (!block) return [] as readonly ReceiptLog[]
				fromBlockNum = block.number
				toBlockNum = block.number
			} else {
				const first = node.forkBlockNumber ?? 0n
				const from = logFilterBound(params.fromBlock, head.number, first) ?? head.number
				const to = logFilterBound(params.toBlock, head.number, first) ?? head.number
				// Scan only the intersection with local history, even for explicit numeric ranges.
				fromBlockNum = from < first ? first : from
				toBlockNum = to > head.number ? head.number : to
			}

			// Collect logs from blocks in range
			const allLogs: ReceiptLog[] = []

			for (let blockNum = fromBlockNum; blockNum <= toBlockNum; blockNum++) {
				const block = yield* node.blockchain
					.getBlockByNumber(blockNum)
					.pipe(Effect.catchTag("BlockNotFoundError", () => Effect.succeed(null)))
				if (!block || !block.transactionHashes) continue

				// For each transaction in the block, get its receipt
				for (const txHash of block.transactionHashes) {
					const receipt = yield* node.txPool
						.getReceipt(txHash)
						.pipe(Effect.catchTag("TransactionNotFoundError", () => Effect.succeed(null)))
					// Tx hashes derive from sender + nonce, so a nonce reused after evm_revert replaces the
					// receipt of an earlier block. Only report a receipt for the block that owns it.
					if (!receipt || receipt.blockHash !== block.hash) continue

					// Filter logs
					for (const log of receipt.logs) {
						if (matchesAddress(log, params.address) && matchesTopics(log, params.topics)) {
							allLogs.push(log)
						}
					}
				}
			}

			return allLogs
		})
