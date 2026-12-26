import { Effect, Ref } from "effect"
import { bytesToHex, unsigned } from "../evm/conversions.js"
import {
	blockNumberHandler,
	callHandler,
	chainIdHandler,
	estimateGasHandler,
	gasPriceHandler,
	getAccountsHandler,
	getBalanceHandler,
	getBlockByHashHandler,
	getBlockByNumberHandler,
	getCodeHandler,
	getLogsHandler,
	getStorageAtHandler,
	getTransactionByHashHandler,
	getTransactionCountHandler,
	getTransactionReceiptHandler,
	sendTransactionHandler,
} from "../handlers/index.js"
import { logsBloom } from "../node/bloom.js"
import type { TevmNodeShape } from "../node/index.js"
import { InternalError, InvalidParamsError, type ProcedureError, RevertError, wrapErrors } from "./errors.js"
import { serializeBlock, serializeLog, serializeTransaction } from "./helpers.js"
import { blockHeight, booleanParam, requireCurrent, transactionParams } from "./params.js"

// ---------------------------------------------------------------------------
// Serialization helpers
// ---------------------------------------------------------------------------

/** Convert bigint to minimal 0x-prefixed hex (e.g. 42n → "0x2a"). */
export const bigintToHex = (n: bigint): string => `0x${n.toString(16)}`

/** Convert bigint to 32-byte zero-padded 0x-prefixed hex. */
export const bigintToHex32 = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`

// ---------------------------------------------------------------------------
// Procedure type — each takes params array, returns hex string
// ---------------------------------------------------------------------------

/** A JSON-RPC procedure: takes params array, returns a JSON-serializable result. */
export type ProcedureResult =
	| string
	| boolean
	| readonly string[]
	| readonly Record<string, unknown>[]
	| Record<string, unknown>
	| null
export type Procedure = (params: readonly unknown[]) => Effect.Effect<ProcedureResult, ProcedureError>

// ---------------------------------------------------------------------------
// Procedures
// ---------------------------------------------------------------------------

/** eth_chainId → hex chain ID (e.g. "0x7a69" for 31337). */
export const ethChainId =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		chainIdHandler(node)().pipe(Effect.map(bigintToHex))

/** eth_blockNumber → hex block number (e.g. "0x0"). */
export const ethBlockNumber =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		wrapErrors(blockNumberHandler(node)().pipe(Effect.map(bigintToHex)))

/** eth_call → hex return data from EVM execution. */
export const ethCall =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				yield* requireCurrent(node, params[1])
				const result = yield* callHandler(node)(transactionParams(params[0]))
				if (!result.success)
					return yield* Effect.fail(
						new RevertError({
							message: "execution reverted",
							data: bytesToHex(result.output),
						}),
					)
				return bytesToHex(result.output)
			}),
		)

/** eth_getBalance → hex balance (minimal). */
export const ethGetBalance =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				yield* requireCurrent(node, params[1])
				const address = params[0] as string
				const balance = yield* getBalanceHandler(node)({ address })
				return bigintToHex(balance)
			}),
		)

/** eth_getCode → hex bytecode. */
export const ethGetCode =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				yield* requireCurrent(node, params[1])
				const address = params[0] as string
				const code = yield* getCodeHandler(node)({ address })
				return bytesToHex(code)
			}),
		)

/** eth_getStorageAt → 32-byte zero-padded hex value. */
export const ethGetStorageAt =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				yield* requireCurrent(node, params[2])
				const address = params[0] as string
				const slot = params[1] as string
				const value = yield* getStorageAtHandler(node)({ address, slot })
				return bigintToHex32(value)
			}),
		)

/** eth_getTransactionCount → hex nonce (minimal). */
export const ethGetTransactionCount =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				yield* requireCurrent(node, params[1])
				const address = params[0] as string
				const nonce = yield* getTransactionCountHandler(node)({ address })
				return bigintToHex(nonce)
			}),
		)

/** eth_accounts → array of account addresses. */
export const ethAccounts =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		getAccountsHandler(node)()

/** eth_sendTransaction → transaction hash. */
export const ethSendTransaction =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const tx = transactionParams(params[0])
				if (!tx.from) return yield* Effect.fail(new InvalidParamsError({ message: "Missing sender" }))
				const result = yield* sendTransactionHandler(node)({ ...tx, from: tx.from })
				return result.hash
			}),
		)

/** eth_getTransactionReceipt → receipt object or null. */
export const ethGetTransactionReceipt =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const hash = params[0] as string
				const receipt = yield* getTransactionReceiptHandler(node)({ hash })
				if (receipt === null) return null
				// Serialize receipt to JSON-RPC format (bigints → hex strings)
				return {
					transactionHash: receipt.transactionHash,
					transactionIndex: bigintToHex(BigInt(receipt.transactionIndex)),
					blockHash: receipt.blockHash,
					blockNumber: bigintToHex(receipt.blockNumber),
					from: receipt.from,
					to: receipt.to,
					cumulativeGasUsed: bigintToHex(receipt.cumulativeGasUsed),
					gasUsed: bigintToHex(receipt.gasUsed),
					contractAddress: receipt.contractAddress,
					logsBloom: logsBloom(receipt.logs),
					logs: receipt.logs.map((log) => ({
						address: log.address,
						topics: log.topics,
						data: log.data,
						blockNumber: bigintToHex(log.blockNumber),
						transactionHash: log.transactionHash,
						transactionIndex: bigintToHex(BigInt(log.transactionIndex)),
						blockHash: log.blockHash,
						logIndex: bigintToHex(BigInt(log.logIndex)),
						removed: log.removed,
					})),
					status: bigintToHex(BigInt(receipt.status)),
					effectiveGasPrice: bigintToHex(receipt.effectiveGasPrice),
					type: bigintToHex(BigInt(receipt.type)),
				} satisfies Record<string, unknown>
			}),
		)

// ---------------------------------------------------------------------------
// Block retrieval procedures
// ---------------------------------------------------------------------------

/** eth_getBlockByNumber → block object or null. */
export const ethGetBlockByNumber =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const blockTag = (params[0] as string) ?? "latest"
				const includeFullTxs = params[1] === undefined ? false : booleanParam(params[1])
				const block = yield* getBlockByNumberHandler(node)({ blockTag, includeFullTxs })
				if (!block) return null

				// Resolve full transactions when requested
				let fullTxs: import("../node/tx-pool.js").PoolTransaction[] | undefined
				if (includeFullTxs && block.transactionHashes) {
					fullTxs = []
					for (const txHash of block.transactionHashes) {
						const tx = yield* getTransactionByHashHandler(node)({ hash: txHash })
						if (tx) fullTxs.push(tx)
					}
				}

				return serializeBlock(block, includeFullTxs, fullTxs)
			}),
		)

/** eth_getBlockByHash → block object or null. */
export const ethGetBlockByHash =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const hash = params[0] as string
				const includeFullTxs = params[1] === undefined ? false : booleanParam(params[1])
				const block = yield* getBlockByHashHandler(node)({ hash, includeFullTxs })
				if (!block) return null

				// Resolve full transactions when requested
				let fullTxs: import("../node/tx-pool.js").PoolTransaction[] | undefined
				if (includeFullTxs && block.transactionHashes) {
					fullTxs = []
					for (const txHash of block.transactionHashes) {
						const tx = yield* getTransactionByHashHandler(node)({ hash: txHash })
						if (tx) fullTxs.push(tx)
					}
				}

				return serializeBlock(block, includeFullTxs, fullTxs)
			}),
		)

// ---------------------------------------------------------------------------
// Transaction retrieval procedures
// ---------------------------------------------------------------------------

/** eth_getTransactionByHash → transaction object or null. */
export const ethGetTransactionByHash =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const hash = params[0] as string
				const tx = yield* getTransactionByHashHandler(node)({ hash })
				if (!tx) return null
				return serializeTransaction(tx)
			}),
		)

// ---------------------------------------------------------------------------
// Gas / fee procedures
// ---------------------------------------------------------------------------

/** eth_gasPrice → hex gas price. */
export const ethGasPrice =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		wrapErrors(
			Effect.gen(function* () {
				const price = yield* gasPriceHandler(node)()
				return bigintToHex(price)
			}),
		)

/** eth_maxPriorityFeePerGas → "0x0" (local devnet, no priority fee needed). */
export const ethMaxPriorityFeePerGas =
	(_node: TevmNodeShape): Procedure =>
	(_params) =>
		Effect.succeed("0x0")

/** eth_estimateGas → hex gas estimate. */
export const ethEstimateGas =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				yield* requireCurrent(node, params[1])
				const gas = yield* estimateGasHandler(node)(transactionParams(params[0] ?? {}))
				return bigintToHex(gas)
			}),
		)

/** eth_feeHistory → fee history object. */
export const ethFeeHistory =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const blockCount = unsigned(params[0])
				const head = yield* node.blockchain
					.getHead()
					.pipe(Effect.catchTag("GenesisError", () => Effect.succeed({ number: 0n, baseFeePerGas: 1_000_000_000n })))
				const newest = blockHeight(params[1], head.number)
				const percentiles = params[2] === undefined ? [] : params[2]
				if (
					newest > head.number ||
					!Array.isArray(percentiles) ||
					percentiles.some(
						(p, i) => typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 100 || (i && p < percentiles[i - 1]),
					)
				) {
					return yield* Effect.fail(new InvalidParamsError({ message: "Invalid fee history range or percentiles" }))
				}
				const oldestBlock = blockCount > newest ? 0n : newest - blockCount + 1n
				const baseFeePerGas: string[] = []
				const gasUsedRatio: number[] = []
				const reward: string[][] = []
				for (let number = oldestBlock; number <= newest; number++) {
					const block = yield* node.blockchain.getBlockByNumber(number).pipe(
						Effect.catchTag("BlockNotFoundError", () =>
							Effect.succeed({
								baseFeePerGas: 1_000_000_000n,
								gasLimit: 30_000_000n,
								gasUsed: 0n,
								transactionHashes: [],
							}),
						),
					)
					baseFeePerGas.push(bigintToHex(block.baseFeePerGas))
					gasUsedRatio.push(block.gasLimit ? Number(block.gasUsed) / Number(block.gasLimit) : 0)
					if (!percentiles.length) continue
					const fees: { tip: bigint; gas: bigint }[] = []
					for (const hash of block.transactionHashes ?? []) {
						const receipt = yield* node.txPool.getReceipt(hash)
						fees.push({ tip: receipt.effectiveGasPrice - block.baseFeePerGas, gas: receipt.gasUsed })
					}
					fees.sort((a, b) => Number(a.tip - b.tip))
					reward.push(
						percentiles.map((p: number) => {
							const threshold = (Number(block.gasUsed) * p) / 100
							let gas = 0n
							for (const fee of fees) {
								gas += fee.gas
								if (Number(gas) >= threshold) return bigintToHex(fee.tip)
							}
							return "0x0"
						}),
					)
				}
				const nextFee =
					newest < head.number
						? (yield* node.blockchain.getBlockByNumber(newest + 1n)).baseFeePerGas
						: ((node.nodeConfig && (yield* Ref.get(node.nodeConfig.nextBlockBaseFeePerGas))) ?? head.baseFeePerGas)
				baseFeePerGas.push(bigintToHex(nextFee))
				return {
					oldestBlock: bigintToHex(oldestBlock),
					baseFeePerGas,
					gasUsedRatio,
					reward,
				} satisfies Record<string, unknown>
			}),
		)

// ---------------------------------------------------------------------------
// Log procedures
// ---------------------------------------------------------------------------

/** eth_getLogs → array of log objects. */
export const ethGetLogs =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const filterObj = (params[0] ?? {}) as Record<string, unknown>
				const endpoint = (value: unknown) =>
					value === "latest" || value === "earliest" || value === "pending" ? value : bigintToHex(unsigned(value))
				const logs = yield* getLogsHandler(node)({
					...(filterObj.fromBlock !== undefined ? { fromBlock: endpoint(filterObj.fromBlock) } : {}),
					...(filterObj.toBlock !== undefined ? { toBlock: endpoint(filterObj.toBlock) } : {}),
					...(filterObj.address !== undefined ? { address: filterObj.address as string | readonly string[] } : {}),
					...(filterObj.topics !== undefined
						? { topics: filterObj.topics as readonly (string | readonly string[] | null)[] }
						: {}),
					...(typeof filterObj.blockHash === "string" ? { blockHash: filterObj.blockHash } : {}),
				})
				return logs.map(serializeLog)
			}),
		)

// ---------------------------------------------------------------------------
// Signing / proof stubs
// ---------------------------------------------------------------------------

/** eth_sign → error (no private key signing in devnet). */
export const ethSign =
	(_node: TevmNodeShape): Procedure =>
	(_params) =>
		Effect.fail(new InternalError({ message: "eth_sign is not supported — use eth_sendTransaction instead" }))

/** Do not present placeholder arrays as authenticated proofs. */
export const ethGetProof =
	(_node: TevmNodeShape): Procedure =>
	() =>
		Effect.fail(new InternalError({ message: "eth_getProof is unsupported on this devnet" }))

export const ethNewFilter =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const filterObj = (params[0] ?? {}) as Record<string, unknown>
				const head = yield* node.blockchain
					.getHead()
					.pipe(Effect.catchTag("GenesisError", () => Effect.succeed({ number: 0n })))

				const fromBlock = filterObj.fromBlock === undefined ? undefined : blockHeight(filterObj.fromBlock, head.number)
				const toBlock =
					filterObj.toBlock === undefined || filterObj.toBlock === "latest" || filterObj.toBlock === "pending"
						? undefined
						: blockHeight(filterObj.toBlock, head.number)
				const id = node.filterManager.newFilter(
					{
						...(fromBlock !== undefined ? { fromBlock } : {}),
						...(toBlock !== undefined ? { toBlock } : {}),
						...(filterObj.address !== undefined ? { address: filterObj.address as string | readonly string[] } : {}),
						...(filterObj.topics !== undefined
							? { topics: filterObj.topics as readonly (string | readonly string[] | null)[] }
							: {}),
					},
					head.number,
				)
				return id
			}),
		)

/** eth_getFilterChanges → changes since last poll. */
export const ethGetFilterChanges =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const filterId = params[0] as string
				const filter = node.filterManager.getFilter(filterId)
				if (!filter) {
					return yield* Effect.fail(new InvalidParamsError({ message: `Filter ${filterId} not found` }))
				}

				const head = yield* node.blockchain
					.getHead()
					.pipe(Effect.catchTag("GenesisError", () => Effect.succeed({ number: 0n })))

				if (filter.type === "block") {
					// Return block hashes since last poll
					const hashes: string[] = []
					for (let i = filter.lastPolledBlock + 1n; i <= head.number; i++) {
						const block = yield* node.blockchain
							.getBlockByNumber(i)
							.pipe(Effect.catchTag("BlockNotFoundError", () => Effect.succeed(null)))
						if (block) hashes.push(block.hash)
					}
					node.filterManager.updateLastPolled(filterId, head.number)
					return hashes
				}

				if (filter.type === "pendingTransaction") {
					// Return pending tx hashes
					return filter.events?.splice(0) ?? []
				}

				// Log filter: return logs since last poll
				const logs = yield* getLogsHandler(node)({
					fromBlock: bigintToHex(
						filter.criteria?.fromBlock !== undefined && filter.criteria.fromBlock > filter.lastPolledBlock
							? filter.criteria.fromBlock
							: filter.lastPolledBlock + 1n,
					),
					toBlock: bigintToHex(filter.criteria?.toBlock ?? head.number),
					...(filter.criteria?.address !== undefined ? { address: filter.criteria.address } : {}),
					...(filter.criteria?.topics !== undefined ? { topics: filter.criteria.topics } : {}),
				})
				node.filterManager.updateLastPolled(filterId, head.number)
				return logs.map(serializeLog)
			}),
		)

/** eth_uninstallFilter → boolean success. */
export const ethUninstallFilter =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.sync(() => {
				const filterId = params[0] as string
				return node.filterManager.removeFilter(filterId)
			}),
		)

/** eth_newBlockFilter → hex filter ID. */
export const ethNewBlockFilter =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		wrapErrors(
			Effect.gen(function* () {
				const head = yield* node.blockchain
					.getHead()
					.pipe(Effect.catchTag("GenesisError", () => Effect.succeed({ number: 0n })))
				return node.filterManager.newBlockFilter(head.number)
			}),
		)

/** eth_newPendingTransactionFilter → hex filter ID. */
export const ethNewPendingTransactionFilter =
	(node: TevmNodeShape): Procedure =>
	(_params) =>
		wrapErrors(
			Effect.gen(function* () {
				const head = yield* node.blockchain
					.getHead()
					.pipe(Effect.catchTag("GenesisError", () => Effect.succeed({ number: 0n })))
				return node.filterManager.newPendingTransactionFilter(head.number)
			}),
		)

// ---------------------------------------------------------------------------
// Raw transaction stub
// ---------------------------------------------------------------------------

/** eth_sendRawTransaction → error (needs RLP tx decoding, not yet implemented). */
export const ethSendRawTransaction =
	(_node: TevmNodeShape): Procedure =>
	(_params) =>
		Effect.fail(
			new InternalError({ message: "eth_sendRawTransaction is not yet implemented — use eth_sendTransaction instead" }),
		)

// ---------------------------------------------------------------------------
// Block transaction count procedures
// ---------------------------------------------------------------------------

/** eth_getBlockTransactionCountByHash → hex count of transactions in a block by hash. */
export const ethGetBlockTransactionCountByHash =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const hash = params[0] as string
				const block = yield* getBlockByHashHandler(node)({ hash, includeFullTxs: false })
				if (!block) return null
				return bigintToHex(BigInt(block.transactionHashes?.length ?? 0))
			}),
		)

/** eth_getBlockTransactionCountByNumber → hex count of transactions in a block by number. */
export const ethGetBlockTransactionCountByNumber =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const blockTag = (params[0] as string) ?? "latest"
				const block = yield* getBlockByNumberHandler(node)({ blockTag, includeFullTxs: false })
				if (!block) return null
				return bigintToHex(BigInt(block.transactionHashes?.length ?? 0))
			}),
		)

// ---------------------------------------------------------------------------
// Transaction-by-index procedures
// ---------------------------------------------------------------------------

/** eth_getTransactionByBlockHashAndIndex → tx object or null. */
export const ethGetTransactionByBlockHashAndIndex =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const hash = params[0] as string
				const index = Number(params[1] as string)
				const block = yield* getBlockByHashHandler(node)({ hash, includeFullTxs: false })
				if (!block || !block.transactionHashes) return null
				const txHash = block.transactionHashes[index]
				if (!txHash) return null
				const tx = yield* getTransactionByHashHandler(node)({ hash: txHash })
				if (!tx) return null
				return serializeTransaction(tx)
			}),
		)

/** eth_getTransactionByBlockNumberAndIndex → tx object or null. */
export const ethGetTransactionByBlockNumberAndIndex =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const blockTag = (params[0] as string) ?? "latest"
				const index = Number(params[1] as string)
				const block = yield* getBlockByNumberHandler(node)({ blockTag, includeFullTxs: false })
				if (!block || !block.transactionHashes) return null
				const txHash = block.transactionHashes[index]
				if (!txHash) return null
				const tx = yield* getTransactionByHashHandler(node)({ hash: txHash })
				if (!tx) return null
				return serializeTransaction(tx)
			}),
		)
