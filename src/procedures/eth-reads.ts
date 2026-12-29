// Read methods over blocks, receipts, stored transactions and the pool.

import { Effect } from "effect"
import type { Block } from "../blockchain/block-store.js"
import {
	getBlockByHashHandler,
	getBlockByNumberHandler,
	getLogsHandler,
	getTransactionByHashHandler,
	getTransactionReceiptHandler,
	type HandlerError,
} from "../handlers/index.js"
import type { TevmNodeShape } from "../node/index.js"
import type { PoolTransaction } from "../node/tx-pool.js"
import { InvalidParamsError, wrapErrors } from "./errors.js"
import { bigintToHex, type Procedure } from "./eth.js"
import { serializeLog, serializeReceipt, serializeTransaction } from "./helpers.js"
import { blockParam } from "./simulation-params.js"

/** Find a block by tag, number, hash or EIP-1898 object. */
export const findBlock = (
	node: TevmNodeShape,
	value: unknown,
): Effect.Effect<Block | null, HandlerError | InvalidParamsError> =>
	Effect.gen(function* () {
		const { block = "latest" } = yield* blockParam(value)
		const isHash = typeof block === "string" && /^0x[0-9a-fA-F]{64}$/.test(block)
		const hash = isHash ? block : typeof block === "object" && "blockHash" in block ? block.blockHash : undefined
		if (hash !== undefined)
			return yield* getBlockByHashHandler(node)({ hash: hash.toLowerCase(), includeFullTxs: false })
		const blockTag = typeof block === "object" && "blockNumber" in block ? block.blockNumber : String(block)
		return yield* getBlockByNumberHandler(node)({ blockTag, includeFullTxs: false })
	})

/** eth_syncing → false. The node is always at its own head. */
export const ethSyncing =
	(_node: TevmNodeShape): Procedure =>
	(_params) =>
		Effect.succeed(false)

/** eth_blobBaseFee → "0x1", the lowest possible fee and the value of BLOBBASEFEE. */
export const ethBlobBaseFee =
	(_node: TevmNodeShape): Procedure =>
	(_params) =>
		Effect.succeed("0x1")

/** eth_getBlockReceipts(block) → receipts in block order, or null for an unknown block. */
export const ethGetBlockReceipts =
	(node: TevmNodeShape): Procedure =>
	([block]) =>
		wrapErrors(
			Effect.gen(function* () {
				const found = yield* findBlock(node, block)
				if (!found) return null
				const receipts = yield* Effect.forEach(found.transactionHashes ?? [], (hash) =>
					getTransactionReceiptHandler(node)({ hash }),
				)
				return receipts.filter((receipt) => receipt !== null).map(serializeReceipt)
			}),
		)

/** eth_getUncleCountByBlockNumber and eth_getUncleCountByBlockHash → "0x0", or null for an unknown block. */
export const ethGetUncleCount =
	(node: TevmNodeShape): Procedure =>
	([block]) =>
		wrapErrors(Effect.map(findBlock(node, block), (found) => (found ? "0x0" : null)))

/** eth_getRawTransactionByHash(hash) → signed bytes. Null if the transaction is unknown or was never signed. */
export const ethGetRawTransactionByHash =
	(node: TevmNodeShape): Procedure =>
	([hash]) =>
		wrapErrors(Effect.map(getTransactionByHashHandler(node)({ hash: String(hash) }), (tx) => tx?.envelope?.raw ?? null))

/** eth_getFilterLogs(id) → every log that an installed log filter matches, whether or not it was polled. */
export const ethGetFilterLogs =
	(node: TevmNodeShape): Procedure =>
	([id]) =>
		wrapErrors(
			Effect.gen(function* () {
				const filter = node.filterManager.getFilter(String(id))
				if (filter?.type !== "log") {
					return yield* Effect.fail(new InvalidParamsError({ message: `Log filter ${id} not found` }))
				}
				const { fromBlock, toBlock, address, topics } = filter.criteria ?? {}
				const logs = yield* getLogsHandler(node)({
					...(fromBlock === undefined ? {} : { fromBlock: bigintToHex(fromBlock) }),
					...(toBlock === undefined ? {} : { toBlock: bigintToHex(toBlock) }),
					...(address === undefined ? {} : { address }),
					...(topics === undefined ? {} : { topics }),
				})
				return logs.map(serializeLog)
			}),
		)

// ---------------------------------------------------------------------------
// Transaction pool
// ---------------------------------------------------------------------------

/** Group transactions by sender and nonce. */
const poolContent = (node: TevmNodeShape, show: (tx: PoolTransaction) => unknown) => {
	const group = (transactions: readonly PoolTransaction[]) => {
		const senders: Record<string, Record<string, unknown>> = {}
		for (const tx of transactions) {
			senders[tx.from] = { ...senders[tx.from], [tx.nonce.toString()]: show(tx) }
		}
		return senders
	}
	return Effect.all({
		pending: Effect.map(node.txPool.getPendingTransactions(), group),
		queued: Effect.map(node.txPool.getQueuedTransactions(), group),
	})
}

/** txpool_status → number of transactions that wait for a block, and for an earlier nonce. */
export const txpoolStatus =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		Effect.gen(function* () {
			const { length: pending } = yield* node.txPool.getPendingHashes()
			const { length: queued } = yield* node.txPool.getQueuedTransactions()
			return { pending: bigintToHex(BigInt(pending)), queued: bigintToHex(BigInt(queued)) }
		})

/** txpool_content → waiting transactions by sender and nonce. */
export const txpoolContent =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		poolContent(node, serializeTransaction)

/** txpool_inspect → one line of text for each waiting transaction. */
export const txpoolInspect =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		poolContent(
			node,
			({ to, value, gas, gasPrice, maxFeePerGas }) =>
				`${to ?? "contract creation"}: ${value} wei + ${gas} gas × ${maxFeePerGas ?? gasPrice} wei`,
		)
