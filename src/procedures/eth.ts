import { Effect } from "effect"
import type { Block } from "../blockchain/block-store.js"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { AccessList } from "../evm/wasm.js"
import type { Authorization } from "../handlers/authorizations.js"
import { logFilterBound } from "../handlers/getLogs.js"
import {
	blockNumberHandler,
	type CallParams,
	callHandler,
	chainIdHandler,
	createAccessListHandler,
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
	type SendTransactionParams,
	sendRawTransactionHandler,
	sendTransactionHandler,
} from "../handlers/index.js"
import type { TevmNodeShape } from "../node/index.js"
import type { PoolTransaction } from "../node/tx-pool.js"
import { CallRevertedError, type ExecutionError, InvalidParamsError, wrapErrors } from "./errors.js"
import { serializeBlock, serializeLog, serializeReceipt, serializeTransaction } from "./helpers.js"
import { addressParam, blockParam, overrideParams } from "./simulation-params.js"

// ---------------------------------------------------------------------------
// Serialization helpers
// ---------------------------------------------------------------------------

/** Convert bigint to minimal 0x-prefixed hex (e.g. 42n → "0x2a"). */
export const bigintToHex = (n: bigint): string => `0x${n.toString(16)}`

/** Convert bigint to 32-byte zero-padded 0x-prefixed hex. */
export const bigintToHex32 = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`

/** RPC quantities and padded keys address the same 32-byte storage slot. */
export const parseStorageSlot = (slot: unknown): Effect.Effect<string, InvalidParamsError> => {
	if (typeof slot !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(slot)) {
		return Effect.fail(new InvalidParamsError({ message: "Storage slot must be 0x followed by 1 to 64 hex digits" }))
	}
	return Effect.succeed(`0x${slot.slice(2).padStart(64, "0")}`)
}

// ---------------------------------------------------------------------------
// Procedure type — each takes params array, returns hex string
// ---------------------------------------------------------------------------

/** A JSON-RPC procedure: takes params array, returns a JSON-serializable result. */
export type ProcedureResult =
	string | number | boolean | readonly string[] | readonly Record<string, unknown>[] | Record<string, unknown> | null
export type Procedure = (
	params: readonly unknown[],
) => Effect.Effect<ProcedureResult, ExecutionError | InvalidParamsError>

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

// Accept both JSON-RPC names for the same bytes. A conflicting pair must
// fail before a transaction reaches the node or changes its nonce.
export const transactionData = ({
	data,
	input,
}: Record<string, unknown>): Effect.Effect<{ data?: string }, InvalidParamsError> => {
	if ((data != null && typeof data !== "string") || (input != null && typeof input !== "string")) {
		return Effect.fail(new InvalidParamsError({ message: "data and input must be hex strings" }))
	}
	if (data != null && input != null && data.toLowerCase() !== input.toLowerCase()) {
		return Effect.fail(new InvalidParamsError({ message: "data and input must contain the same bytes" }))
	}
	const bytes = data ?? input
	return Effect.succeed(bytes == null ? {} : { data: bytes })
}

/** Read an EIP-2930 access list. An entry that is not an address with 32-byte keys fails the request. */
const accessListParam = ({
	accessList,
}: Record<string, unknown>): Effect.Effect<{ accessList?: AccessList }, InvalidParamsError> => {
	if (accessList == null) return Effect.succeed({})
	const isHex = (value: unknown, bytes: number): value is string =>
		typeof value === "string" && value.length === 2 + bytes * 2 && /^0x[0-9a-fA-F]+$/.test(value)
	const entries: { address: Uint8Array; storageKeys: Uint8Array[] }[] = []
	for (const entry of Array.isArray(accessList) ? accessList : [undefined]) {
		const { address, storageKeys = [] } = (entry ?? {}) as Record<string, unknown>
		if (!isHex(address, 20) || !Array.isArray(storageKeys) || !storageKeys.every((key) => isHex(key, 32))) {
			return Effect.fail(
				new InvalidParamsError({ message: "accessList must hold entries with an address and 32-byte storageKeys" }),
			)
		}
		entries.push({ address: hexToBytes(address), storageKeys: storageKeys.map(hexToBytes) })
	}
	return Effect.succeed({ accessList: entries })
}

/** Read EIP-7702 authorizations. Clients name the parity of the signature yParity or v. */
const authorizationsParam = ({
	authorizationList,
}: Record<string, unknown>): Effect.Effect<{ authorizationList?: readonly Authorization[] }, InvalidParamsError> =>
	authorizationList == null
		? Effect.succeed({})
		: Effect.try({
				try: () => ({
					authorizationList: (authorizationList as Record<string, string>[]).map((item) => {
						const { address = "", chainId = "", nonce = "", r = "", s = "" } = item
						const [parity = ""] = [item.yParity ?? item.v]
						const isHex = [chainId, nonce, parity, r, s].every((value) => /^0x[0-9a-fA-F]{1,64}$/.test(value))
						if (!isHex || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("malformed")
						const v = BigInt(parity)
						return {
							...{ address: address.toLowerCase(), chainId: BigInt(chainId), nonce: BigInt(nonce) },
							...{ yParity: Number(v >= 27n ? v - 27n : v), r: BigInt(r), s: BigInt(s) },
						}
					}),
				}),
				catch: () =>
					new InvalidParamsError({
						message: "authorizationList must hold entries with chainId, address, nonce, yParity, r and s in hex",
					}),
			})

/** Read the transaction object that simulations take. */
export const callParams = (value: unknown): Effect.Effect<CallParams, InvalidParamsError> =>
	Effect.gen(function* () {
		const call = (value ?? {}) as Record<string, unknown>
		return {
			...(call.to == null ? {} : { to: yield* addressParam(call.to, "to") }),
			...(call.from == null ? {} : { from: yield* addressParam(call.from, "from") }),
			...(yield* transactionData(call)),
			...(call.value !== undefined ? { value: BigInt(call.value as string) } : {}),
			...(call.gas !== undefined ? { gas: BigInt(call.gas as string) } : {}),
			...(call.gasPrice !== undefined ? { gasPrice: BigInt(call.gasPrice as string) } : {}),
			...(yield* accessListParam(call)),
			...(yield* authorizationsParam(call)),
		}
	})

const quantityFields = ["value", "gas", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "nonce"] as const

/** Read the transaction object that eth_sendTransaction and eth_signTransaction take. */
export const transactionParams = (
	node: TevmNodeShape,
	value: unknown,
): Effect.Effect<SendTransactionParams, InvalidParamsError> =>
	Effect.gen(function* () {
		const tx = (value ?? {}) as Record<string, unknown>
		const invalid = (message: string) => Effect.fail(new InvalidParamsError({ message }))
		const from = yield* addressParam(tx.from, "from")
		const quantity = (name: string) =>
			tx[name] == null
				? Effect.succeed({})
				: Effect.try({
						try: () => ({ [name]: BigInt(tx[name] as string) }),
						catch: () => new InvalidParamsError({ message: `${name} must be a hex quantity` }),
					})
		const quantities = Object.assign({}, ...(yield* Effect.forEach(quantityFields, quantity)))
		const { type, chainId } = Object.assign({}, yield* quantity("type"), yield* quantity("chainId")) as Record<
			string,
			bigint
		>
		// Sending these as another type would silently drop what makes them different.
		if (type === 3n || (type !== undefined && type > 4n) || tx.blobVersionedHashes != null) {
			return yield* invalid("Blob (type 3) transactions are not supported")
		}
		const { authorizationList } = yield* authorizationsParam(tx)
		if (authorizationList ? authorizationList.length === 0 || (type ?? 4n) !== 4n : type === 4n) {
			return yield* invalid("A set-code transaction (type 4), and no other type, needs an authorizationList")
		}
		const expected = yield* chainIdHandler(node)()
		if (chainId !== undefined && chainId !== expected) {
			return yield* invalid(`Transaction is for chain ${chainId}, but this node runs chain ${expected}`)
		}
		return {
			from,
			...(tx.to == null ? {} : { to: yield* addressParam(tx.to, "to") }),
			...quantities,
			...(type === undefined ? {} : { type: Number(type) }),
			...(yield* transactionData(tx)),
			...(yield* accessListParam(tx)),
			...(authorizationList ? { authorizationList } : {}),
		}
	})

/** Read the arguments that simulations share: transaction, block, state overrides and block overrides. */
const simulationParams = ([call, block, state, header]: readonly unknown[]) =>
	Effect.gen(function* () {
		return { ...(yield* callParams(call)), ...(yield* blockParam(block)), ...(yield* overrideParams(state, header)) }
	})

/** eth_call → hex return data from EVM execution. */
export const ethCall =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				return yield* callHandler(node)(yield* simulationParams(params))
			}),
		).pipe(
			Effect.flatMap((result) => {
				const data = bytesToHex(result.output)
				return result.success ? Effect.succeed(data) : Effect.fail(new CallRevertedError({ data }))
			}),
		)

/** eth_getBalance → hex balance (minimal). */
export const ethGetBalance =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const address = yield* addressParam(params[0])
				const balance = yield* getBalanceHandler(node)({ address, ...(yield* blockParam(params[1])) })
				return bigintToHex(balance)
			}),
		)

/** eth_getCode → hex bytecode. */
export const ethGetCode =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const address = yield* addressParam(params[0])
				const code = yield* getCodeHandler(node)({ address, ...(yield* blockParam(params[1])) })
				return bytesToHex(code)
			}),
		)

/** eth_getStorageAt → 32-byte zero-padded hex value. */
export const ethGetStorageAt =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		Effect.gen(function* () {
			const slot = yield* parseStorageSlot(params[1])
			const address = yield* addressParam(params[0])
			const value = yield* wrapErrors(getStorageAtHandler(node)({ address, slot, ...(yield* blockParam(params[2])) }))
			return bigintToHex32(value)
		})

/** eth_getTransactionCount → hex nonce (minimal). */
export const ethGetTransactionCount =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const address = yield* addressParam(params[0])
				const nonce = yield* getTransactionCountHandler(node)({ address, ...(yield* blockParam(params[1])) })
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
				const result = yield* sendTransactionHandler(node)(yield* transactionParams(node, params[0]))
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
				return serializeReceipt(receipt)
			}),
		)

// ---------------------------------------------------------------------------
// Block retrieval procedures
// ---------------------------------------------------------------------------

/** Even a response with hashes only needs the transactions, because the block's bloom covers their logs. */
const blockResponse = (node: TevmNodeShape, block: Block, includeFullTxs: boolean) =>
	Effect.map(
		Effect.forEach(block.transactionHashes ?? [], (hash) => getTransactionByHashHandler(node)({ hash })),
		(txs) =>
			serializeBlock(
				block,
				includeFullTxs,
				txs.filter((tx) => tx !== null),
			),
	)

/** eth_getBlockByNumber → block object or null. */
export const ethGetBlockByNumber =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const blockTag = (params[0] as string) ?? "latest"
				if (!/^(0x[0-9a-fA-F]{1,64}|latest|pending|safe|finalized|earliest)$/.test(blockTag)) {
					return yield* Effect.fail(new InvalidParamsError({ message: `Invalid block tag: ${blockTag}` }))
				}
				const includeFullTxs = (params[1] as boolean) ?? false
				const block = yield* getBlockByNumberHandler(node)({ blockTag, includeFullTxs })
				if (!block) return null
				return yield* blockResponse(node, block, includeFullTxs)
			}),
		)

/** eth_getBlockByHash → block object or null. */
export const ethGetBlockByHash =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const hash = params[0] as string
				const includeFullTxs = (params[1] as boolean) ?? false
				const block = yield* getBlockByHashHandler(node)({ hash, includeFullTxs })
				if (!block) return null
				return yield* blockResponse(node, block, includeFullTxs)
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
				const gas = yield* estimateGasHandler(node)(yield* simulationParams(params))
				return bigintToHex(gas)
			}),
		)

/** eth_createAccessList → access list and the gas used with it. */
export const ethCreateAccessList =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const { gasUsed, ...result } = yield* createAccessListHandler(node)(yield* simulationParams(params))
				return { ...result, gasUsed: bigintToHex(gasUsed) } satisfies Record<string, unknown>
			}),
		)

/** Read the reward percentiles of eth_feeHistory: numbers from 0 to 100 in ascending order. */
const percentilesParam = (value: unknown): Effect.Effect<readonly number[], InvalidParamsError> => {
	const list: readonly unknown[] = Array.isArray(value) ? value : value == null ? [] : [value]
	return list.every((p, i) => typeof p === "number" && p >= 0 && p <= 100 && (i === 0 || p >= Number(list[i - 1])))
		? Effect.succeed(list as readonly number[])
		: Effect.fail(new InvalidParamsError({ message: "Reward percentiles must ascend from 0 to 100" }))
}

/** Tip per gas at each percentile of the gas in a block, as in Geth. An empty block has zero tips. */
const tipsAt = (
	percentiles: readonly number[],
	baseFee: bigint,
	txs: readonly Pick<PoolTransaction, "gasUsed" | "effectiveGasPrice">[],
): string[] => {
	const sorted = txs
		.map(({ gasUsed = 0n, effectiveGasPrice = baseFee }) => ({
			gas: Number(gasUsed),
			// Unsigned transactions may pay less than the base fee.
			tip: effectiveGasPrice > baseFee ? effectiveGasPrice - baseFee : 0n,
		}))
		.sort((a, b) => (a.tip < b.tip ? -1 : a.tip > b.tip ? 1 : 0))
	const total = sorted.reduce((sum, { gas }) => sum + gas, 0)
	return percentiles.map((percentile) => {
		let seen = 0
		const reached = sorted.find(({ gas }) => {
			seen += gas
			return seen >= (total * percentile) / 100
		})
		return bigintToHex(reached?.tip ?? 0n)
	})
}

/** eth_feeHistory → fee history object. */
export const ethFeeHistory =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const blockCount = Number(params[0] as string)
				const percentiles = yield* percentilesParam(params[2])
				const head = yield* node.blockchain
					.getHead()
					.pipe(
						Effect.catchTag("GenesisError", () =>
							Effect.succeed({ number: 0n, baseFeePerGas: 1_000_000_000n, gasUsed: 0n, gasLimit: 30_000_000n }),
						),
					)

				const baseFeePerGas: string[] = []
				const gasUsedRatio: number[] = []
				const reward: string[][] = []
				const first = node.forkBlockNumber ?? 0n
				const count = Math.min(blockCount, Number(head.number - first + 1n))
				const oldestBlock = head.number - BigInt(count) + 1n

				for (let i = 0; i < count; i++) {
					const blockNum = oldestBlock + BigInt(i)
					const block = yield* node.blockchain.getBlockByNumber(blockNum).pipe(
						Effect.catchTag("BlockNotFoundError", () =>
							Effect.succeed({
								baseFeePerGas: 1_000_000_000n,
								gasUsed: 0n,
								gasLimit: 30_000_000n,
								transactionHashes: [],
							}),
						),
					)
					baseFeePerGas.push(bigintToHex(block.baseFeePerGas))
					gasUsedRatio.push(block.gasLimit > 0n ? Number(block.gasUsed) / Number(block.gasLimit) : 0)
					if (percentiles.length > 0) {
						const txs = yield* Effect.forEach(block.transactionHashes ?? [], (hash) =>
							getTransactionByHashHandler(node)({ hash }),
						)
						reward.push(
							tipsAt(
								percentiles,
								block.baseFeePerGas,
								txs.filter((tx) => tx !== null),
							),
						)
					}
				}

				// Add one more baseFee for the "next" block
				baseFeePerGas.push(bigintToHex(head.baseFeePerGas))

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
				const logs = yield* getLogsHandler(node)({
					...(typeof filterObj.fromBlock === "string" ? { fromBlock: filterObj.fromBlock } : {}),
					...(typeof filterObj.toBlock === "string" ? { toBlock: filterObj.toBlock } : {}),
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
// Proof stub
// ---------------------------------------------------------------------------

/** eth_getProof → proof structure with actual account state (proofs are stubs). */
export const ethGetProof =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const address = yield* addressParam(params[0])
				const addrBytes = hexToBytes(address)
				const account = yield* node.hostAdapter.getAccount(addrBytes)
				return {
					address,
					accountProof: [],
					balance: bigintToHex(account.balance),
					codeHash: bytesToHex(account.codeHash),
					nonce: bigintToHex(account.nonce),
					storageHash: `0x${"00".repeat(32)}`,
					storageProof: [],
				} satisfies Record<string, unknown>
			}),
		)

// ---------------------------------------------------------------------------
// Filter procedures
// ---------------------------------------------------------------------------

/** eth_newFilter → hex filter ID. */
export const ethNewFilter =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		wrapErrors(
			Effect.gen(function* () {
				const filterObj = (params[0] ?? {}) as Record<string, unknown>
				const head = yield* node.blockchain
					.getHead()
					.pipe(Effect.catchTag("GenesisError", () => Effect.succeed({ number: 0n })))

				const earliest = node.forkBlockNumber ?? 0n
				const fromBlock = logFilterBound(filterObj.fromBlock, head.number, earliest)
				const toBlock = logFilterBound(filterObj.toBlock, undefined, earliest)
				// The cursor is exclusive. Keep a missing start at the installation
				// head, but let the first poll include explicitly requested history.
				const cursor = fromBlock !== undefined && fromBlock <= head.number ? fromBlock - 1n : head.number

				const id = node.filterManager.newFilter(
					{
						...(fromBlock !== undefined ? { fromBlock } : {}),
						...(toBlock !== undefined ? { toBlock } : {}),
						...(filterObj.address !== undefined ? { address: filterObj.address as string | readonly string[] } : {}),
						...(filterObj.topics !== undefined
							? { topics: filterObj.topics as readonly (string | readonly string[] | null)[] }
							: {}),
					},
					cursor,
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
					// A transaction that was mined before this poll still counts as an arrival.
					const { hashes, next } = yield* node.txPool.arrivals(Number(filter.lastPolledBlock))
					node.filterManager.updateLastPolled(filterId, BigInt(next))
					return hashes
				}

				// Intersect the unpolled interval with the requested inclusive
				// range. Pin the upper bound to the very same head as the cursor.
				const next = filter.lastPolledBlock + 1n
				const { fromBlock = next, toBlock = head.number } = filter.criteria ?? {}
				const start = fromBlock > next ? fromBlock : next
				const end = toBlock < head.number ? toBlock : head.number
				const logs =
					start > end
						? []
						: yield* getLogsHandler(node)({
								fromBlock: bigintToHex(start),
								toBlock: bigintToHex(end),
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
		Effect.map(node.txPool.arrivals(0), ({ next }) => node.filterManager.newPendingTransactionFilter(BigInt(next)))

// ---------------------------------------------------------------------------
// Raw transaction
// ---------------------------------------------------------------------------

/** eth_sendRawTransaction → hash of the signed transaction. */
export const ethSendRawTransaction =
	(node: TevmNodeShape): Procedure =>
	(params) =>
		typeof params[0] === "string"
			? wrapErrors(sendRawTransactionHandler(node)(params[0]).pipe(Effect.map(({ hash }) => hash)))
			: Effect.fail(new InvalidParamsError({ message: "eth_sendRawTransaction expects the signed transaction as hex" }))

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
				if (!/^(0x[0-9a-fA-F]{1,64}|latest|pending|safe|finalized|earliest)$/.test(blockTag)) {
					return yield* Effect.fail(new InvalidParamsError({ message: `Invalid block tag: ${blockTag}` }))
				}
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
				if (!/^(0x[0-9a-fA-F]{1,64}|latest|pending|safe|finalized|earliest)$/.test(blockTag)) {
					return yield* Effect.fail(new InvalidParamsError({ message: `Invalid block tag: ${blockTag}` }))
				}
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
