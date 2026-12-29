// Runs calls in blocks that do not exist yet, each on the state that the ones before it left (eth_simulateV1).
// Defaults, limits and error codes follow Geth.

import { Effect } from "effect"
import type { Block } from "../blockchain/block-store.js"
import type { CallFrame } from "../evm/call-tracer.js"
import { bigintToBytes32, bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { ConversionError, WasmExecutionError } from "../evm/errors.js"
import { chargedGas, intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { BlockContext, ExecuteResult, ExecutionLog, HostAccount, HostCallbacks } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { syntheticBlockHash } from "../node/mining.js"
import type { PoolTransaction, ReceiptLog } from "../node/tx-pool.js"
import { type Delegations, delegate, NO_DELEGATIONS } from "./authorizations.js"
import { contextFor, executionCallbacks } from "./blockContext.js"
import { MAX_SIMULATION_GAS } from "./call.js"
import { HandlerError, SimulationError, type UnknownBlockError } from "./errors.js"
import type { BlockOverrides, StateOverrides } from "./overrides.js"
import { effectivePrice, executeTransaction, type SendTransactionParams, safeHexToBytes } from "./sendTransaction.js"
import { signTransaction, type TransactionFees } from "./signing.js"
import { type BlockRef, stateAt } from "./stateAt.js"

export interface SimulatedBlockParams {
	readonly blockOverrides?: BlockOverrides
	/** Changes to the state before the first call of the block. */
	readonly stateOverrides?: StateOverrides
	readonly calls: readonly SendTransactionParams[]
}

export interface SimulateParams {
	readonly blocks: readonly SimulatedBlockParams[]
	/** Block to build on. Defaults to the current state. */
	readonly block?: BlockRef
	/** Report transfers of ether as logs of an ERC-20 token. */
	readonly traceTransfers?: boolean
	/** Apply the rules for a real transaction: its nonce has to be the next one, and it has to pay the base fee. */
	readonly validation?: boolean
}

export interface SimulatedCall {
	readonly success: boolean
	readonly output: Uint8Array
	readonly gasUsed: bigint
	readonly logs: readonly ReceiptLog[]
	/** Why the code stopped, unless it reverted. */
	readonly halt?: string
}

export interface SimulatedBlock {
	readonly block: Block
	readonly transactions: readonly PoolTransaction[]
	readonly calls: readonly SimulatedCall[]
}

const MAX_BLOCKS = 256n
const BLOCK_SECONDS = 12n

const fail = (code: number, message: string) => Effect.fail(new SimulationError({ code, message }))

const NONCE_TOO_LOW = -38010
const NONCE_TOO_HIGH = -38011
const FEE_CAP_TOO_LOW = -38012
const INTRINSIC_GAS_TOO_LOW = -38013
const INSUFFICIENT_FUNDS = -38014
const BLOCK_GAS_LIMIT_REACHED = -38015
const BLOCK_NUMBER_INVALID = -38020
const BLOCK_TIMESTAMP_INVALID = -38021
const LIMIT_EXCEEDED = -38026
const INVALID_PARAMS = -32602

const NOBODY: HostAccount = { nonce: 0n, balance: 0n, code: new Uint8Array(0) }

/** State that a simulation changes. It keeps the changes apart from the state it starts from. */
const workingState = (start: HostCallbacks) => {
	const accounts = new Map<string, HostAccount>()
	const slots = new Map<string, Map<string, bigint>>()
	/** Accounts whose slots at the start no longer count. */
	const cleared = new Set<string>()

	const getAccount = (address: Uint8Array): Effect.Effect<HostAccount, WasmExecutionError> => {
		const changed = accounts.get(bytesToHex(address))
		return changed ? Effect.succeed(changed) : (start.onAccountRead?.(address) ?? Effect.succeed(NOBODY))
	}
	const update = (address: string, change: (account: HostAccount) => HostAccount) =>
		Effect.map(getAccount(hexToBytes(address)), (account) => void accounts.set(address, change(account)))
	const clear = (address: string) => {
		cleared.add(address)
		slots.delete(address)
	}
	const setSlot = (address: string, slot: string, value: bigint) => {
		const known = slots.get(address) ?? new Map<string, bigint>()
		slots.set(address, known.set(slot, value))
	}

	return {
		getAccount,
		update,
		host: {
			...start,
			onAccountRead: getAccount,
			onStorageRead: (address, slot) => {
				const key = bytesToHex(address)
				const value = slots.get(key)?.get(bytesToHex(slot)) ?? (cleared.has(key) ? 0n : undefined)
				if (value !== undefined) return Effect.succeed(bigintToBytes32(value))
				return start.onStorageRead?.(address, slot) ?? Effect.succeed(new Uint8Array(32))
			},
		} satisfies HostCallbacks,
		override: (overrides: StateOverrides) =>
			Effect.forEach(
				overrides,
				([address, { slots: replaced = [], replaceStorage, ...fields }]) => {
					if (replaceStorage) clear(address)
					for (const [slot, value] of replaced) setSlot(address, slot, value)
					return update(address, (account) => ({ ...account, ...fields }))
				},
				{ discard: true },
			),
		commit: ({ deletedAccounts = [], accountWrites = [], storageWrites = [] }: ExecuteResult) =>
			Effect.gen(function* () {
				for (const address of deletedAccounts.map(bytesToHex)) {
					clear(address)
					accounts.set(address, NOBODY)
				}
				for (const { address, ...fields } of accountWrites) {
					yield* update(bytesToHex(address), (account) => ({ ...account, ...fields }))
				}
				for (const { address, slot, value } of storageWrites) setSlot(bytesToHex(address), bytesToHex(slot), value)
			}),
	}
}

/** Address that Geth reports for the token that stands for ether. */
const ETHER = hexToBytes(`0x${"ee".repeat(20)}`)
/** keccak256("Transfer(address,address,uint256)") */
const TRANSFER = hexToBytes("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef")

const transferLog = ({ from, to = "0x0", value = 0n }: CallFrame): ExecutionLog => ({
	address: ETHER,
	topics: [TRANSFER, bigintToBytes32(BigInt(from)), bigintToBytes32(BigInt(to))],
	data: bigintToBytes32(value),
})

/** Logs of a call and its subcalls in the order of emission, with one for each transfer. */
const logsWithTransfers = (frame: CallFrame): ExecutionLog[] => {
	if (frame.error !== undefined) return []
	const moves = frame.type !== "DELEGATECALL" && (frame.value ?? 0n) > 0n
	const before = (position: number) => frame.logs.filter((log) => log.position === position)
	return [
		...(moves ? [transferLog(frame)] : []),
		...frame.calls.flatMap((call, position) => [...before(position), ...logsWithTransfers(call)]),
		...before(frame.calls.length),
	]
}

/** Give every block a number and a time, and fill the gaps between their numbers with empty blocks. */
const schedule = (blocks: readonly SimulatedBlockParams[], base: Block) =>
	Effect.gen(function* () {
		const scheduled: (SimulatedBlockParams & { readonly number: bigint; readonly timestamp: bigint })[] = []
		let { number, timestamp } = base
		for (const block of blocks) {
			const { blockOverrides = {} } = block
			const next = blockOverrides.number ?? number + 1n
			if (next <= number) {
				return yield* fail(BLOCK_NUMBER_INVALID, `block numbers must be in order: ${next} <= ${number}`)
			}
			if (next - base.number > MAX_BLOCKS) return yield* fail(LIMIT_EXCEEDED, "too many blocks")
			while (++number < next) {
				timestamp += BLOCK_SECONDS
				scheduled.push({ calls: [], number, timestamp })
			}
			const time = blockOverrides.timestamp ?? timestamp + BLOCK_SECONDS
			if (time <= timestamp) {
				return yield* fail(BLOCK_TIMESTAMP_INVALID, `block timestamps must be in order: ${time} <= ${timestamp}`)
			}
			timestamp = time
			scheduled.push({ ...block, number, timestamp })
		}
		return scheduled
	})

/** Fees of a call, which is free unless it names a price. */
const callFees = ({ gasPrice, maxFeePerGas, maxPriorityFeePerGas }: SendTransactionParams): TransactionFees =>
	gasPrice === undefined
		? { maxFeePerGas: maxFeePerGas ?? 0n, maxPriorityFeePerGas: maxPriorityFeePerGas ?? 0n }
		: { gasPrice }

const failed = Effect.mapError((cause: WasmExecutionError) => new HandlerError({ message: cause.message, cause }))

/**
 * Handler for eth_simulateV1.
 *
 * @param node - The TevmNode facade.
 * @returns A function that runs the blocks and returns each with the results of its calls. Nothing is stored.
 */
export const simulateHandler =
	(node: TevmNodeShape) =>
	({
		blocks,
		block: ref,
		traceTransfers = false,
		validation = false,
	}: SimulateParams): Effect.Effect<
		readonly SimulatedBlock[],
		HandlerError | SimulationError | UnknownBlockError | ConversionError
	> =>
		Effect.gen(function* () {
			if (blocks.length === 0) return yield* fail(INVALID_PARAMS, "blockStateCalls must hold at least one block")
			const { state: start, block: base } = yield* stateAt(node, ref)
			const hashes = new Map<bigint, string>()
			const callbacks = executionCallbacks(node, start.hostCallbacks)
			const state = workingState({
				...callbacks,
				onBlockHash: (number) => {
					const hash = hashes.get(number)
					return hash
						? Effect.succeed(hexToBytes(hash))
						: (callbacks.onBlockHash?.(number) ?? Effect.succeed(new Uint8Array(32)))
				},
			})
			/** Gas left for the whole simulation. */
			let budget = MAX_SIMULATION_GAS

			const runCall = (call: SendTransactionParams, context: BlockContext, blockGasLeft: bigint) =>
				Effect.gen(function* () {
					const { gas: requested, value = 0n } = call
					const from = call.from.toLowerCase()
					const data = yield* safeHexToBytes(call.data ?? "0x")
					const sender = yield* state.getAccount(hexToBytes(from)).pipe(failed)
					const nonce = call.nonce ?? sender.nonce
					if (requested !== undefined && requested > blockGasLeft) {
						return yield* fail(
							BLOCK_GAS_LIMIT_REACHED,
							`block gas limit reached: the call has a limit of ${requested}, and the block has ${blockGasLeft} left`,
						)
					}
					const wanted = requested ?? blockGasLeft
					const gas = wanted < budget ? wanted : budget

					if (validation && nonce < sender.nonce) {
						return yield* fail(NONCE_TOO_LOW, `nonce too low: address ${from}, tx: ${nonce} state: ${sender.nonce}`)
					}
					if (validation && nonce > sender.nonce) {
						return yield* fail(NONCE_TOO_HIGH, `nonce too high: address ${from}, tx: ${nonce} state: ${sender.nonce}`)
					}
					const fees = callFees(call)
					const [cap, tip] = "gasPrice" in fees ? [fees.gasPrice, 0n] : [fees.maxFeePerGas, fees.maxPriorityFeePerGas]
					if (tip > cap) {
						return yield* fail(
							INVALID_PARAMS,
							`max priority fee per gas higher than max fee per gas: address ${from}, maxPriorityFeePerGas: ${tip}, maxFeePerGas: ${cap}`,
						)
					}
					if ((validation || cap > 0n) && cap < context.baseFee) {
						return yield* fail(
							FEE_CAP_TOO_LOW,
							`max fee per gas less than block base fee: address ${from}, maxFeePerGas: ${cap}, baseFee: ${context.baseFee}`,
						)
					}
					const cost = value + gas * cap
					if (sender.balance < cost) {
						return yield* fail(
							INSUFFICIENT_FUNDS,
							`insufficient funds for gas * price + value: address ${from} have ${sender.balance} want ${cost}`,
						)
					}
					const costs = intrinsicGasCosts(
						{
							data,
							isCreate: call.to === undefined,
							...(call.accessList ? { accessList: call.accessList } : {}),
							authorizationCount: call.authorizationList?.length ?? 0,
						},
						node.releaseSpec,
					)
					if (gas < costs.minimum) {
						return yield* gas < wanted
							? fail(
									LIMIT_EXCEEDED,
									`the calls use more than the ${MAX_SIMULATION_GAS} gas that one simulation can use`,
								)
							: fail(INTRINSIC_GAS_TOO_LOW, `intrinsic gas too low: have ${gas}, want ${costs.minimum}`)
					}

					const delegations: Delegations = call.authorizationList
						? yield* delegate(state.host, {
								list: call.authorizationList,
								chainId: context.chainId,
								sender: from,
							}).pipe(failed)
						: NO_DELEGATIONS
					const gasPrice = effectivePrice(fees, context.baseFee)
					const prepaidGas = gas * gasPrice
					const { result } = yield* executeTransaction(
						node,
						{
							from: hexToBytes(from),
							...(call.to === undefined ? {} : { to: call.to }),
							nonce: delegations.accounts.get(from)?.after.nonce ?? nonce,
							data,
							value,
							gas: gas - costs.standard,
							prepaidGas,
							gasPrice,
							block: context,
							...(call.accessList ? { accessList: call.accessList } : {}),
							delegations,
							recordCalls: traceTransfers,
						},
						state.host,
					)
					const gasUsed = chargedGas(costs, result)
					budget -= gasUsed

					for (const [address, { after }] of delegations.accounts) {
						yield* state
							.update(address, (account) => ({ ...account, nonce: after.nonce, code: after.code }))
							.pipe(failed)
					}
					if (result.success) yield* state.commit(result).pipe(failed)
					// The execution withheld the prepaid gas from any balance it wrote.
					const written = result.accountWrites?.some(({ address }) => bytesToHex(address) === from)
					const refund = (written ? prepaidGas : 0n) - gasUsed * gasPrice
					yield* state
						.update(from, (account) => ({
							...account,
							nonce: account.nonce > nonce ? account.nonce : nonce + 1n,
							balance: account.balance + refund,
						}))
						.pipe(failed)

					const envelope = yield* signTransaction(node, {
						from,
						...(call.to === undefined ? {} : { to: call.to }),
						nonce,
						gas,
						value,
						data: call.data ?? "0x",
						fees,
						...(call.accessList ? { accessList: call.accessList } : {}),
						...(call.authorizationList ? { authorizationList: call.authorizationList } : {}),
					})
					const transaction: PoolTransaction = {
						hash: envelope.hash,
						from,
						...(call.to === undefined ? {} : { to: call.to.toLowerCase() }),
						value,
						gas,
						gasPrice,
						nonce,
						data: call.data ?? "0x",
						type: envelope.type,
						...(call.accessList ? { accessList: call.accessList } : {}),
						...(call.authorizationList ? { authorizationList: call.authorizationList } : {}),
						...("maxFeePerGas" in fees ? fees : {}),
						envelope,
					}
					const { success, output, halt } = result
					const logs = result.call ? logsWithTransfers(result.call) : (result.logs ?? [])
					return { transaction, result: { success, output, gasUsed, ...(halt ? { halt } : {}) }, logs }
				})

			const results: SimulatedBlock[] = []
			let parent = base
			for (const { number, timestamp, calls, stateOverrides, blockOverrides } of yield* schedule(blocks, base)) {
				const context: BlockContext = {
					...(yield* contextFor(node, { ...parent, number, timestamp })),
					// Without validation a call can offer less than any base fee.
					baseFee: validation ? parent.baseFeePerGas : 0n,
					...blockOverrides,
				}
				if (stateOverrides) yield* state.override(stateOverrides).pipe(failed)
				const hash = syntheticBlockHash(number)
				const position = { blockHash: hash, blockNumber: number }
				const transactions: PoolTransaction[] = []
				const outcomes: SimulatedCall[] = []
				let gasUsed = 0n
				let logIndex = 0
				for (const [transactionIndex, call] of calls.entries()) {
					const { transaction, result, logs } = yield* runCall(call, context, context.gasLimit - gasUsed)
					gasUsed += result.gasUsed
					const receiptLogs = logs.map(({ address, topics, data }) => ({
						...position,
						address: bytesToHex(address),
						topics: topics.map(bytesToHex),
						data: bytesToHex(data),
						transactionHash: transaction.hash,
						transactionIndex,
						logIndex: logIndex++,
						removed: false,
					}))
					transactions.push({ ...transaction, ...position, transactionIndex, logs: receiptLogs })
					outcomes.push({ ...result, logs: receiptLogs })
				}
				const block: Block = {
					number,
					timestamp,
					hash,
					parentHash: parent.hash,
					gasLimit: context.gasLimit,
					gasUsed,
					baseFeePerGas: context.baseFee,
					coinbase: bytesToHex(context.coinbase),
					transactionHashes: transactions.map((tx) => tx.hash),
				}
				hashes.set(number, hash)
				results.push({ block, transactions, calls: outcomes })
				parent = block
			}
			return results
		})
