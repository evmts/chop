// Runs calls and transactions for the named tracers: the calls they made, and each account before and after.

import { Effect } from "effect"
import type { CallFrame } from "../evm/call-tracer.js"
import { bytesToHex } from "../evm/conversions.js"
import { hostFromReads } from "../evm/host-state.js"
import { chargedGas, intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { ExecuteParams, ExecuteResult, HostCallbacks, HostReads } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { type Delegations, NO_DELEGATIONS, warmList } from "./authorizations.js"
import { simulationTarget } from "./blockContext.js"
import { buildExecuteParams, type CallParams, MAX_SIMULATION_GAS } from "./call.js"
import { HandlerError, type TransactionNotFoundError, type UnknownBlockError } from "./errors.js"
import { DEFAULT_GAS } from "./signing.js"

export interface AccountState {
	readonly nonce: bigint
	readonly balance: bigint
	readonly code: Uint8Array
	/** Slots that the execution used, by 0x-prefixed 32-byte key. */
	readonly storage: ReadonlyMap<string, bigint>
}

export interface TouchedAccount {
	readonly before: AccountState
	readonly after: AccountState
}

export interface TracedExecution {
	/** Outermost call. Its gas and gas used are those of the whole transaction. */
	readonly call: CallFrame
	/** Accounts that the execution used, by address. */
	readonly accounts: ReadonlyMap<string, TouchedAccount>
	/** Position in the block of the first log. */
	readonly firstLog: number
}

const NOTHING: AccountState = { nonce: 0n, balance: 0n, code: new Uint8Array(0), storage: new Map() }

type Slots = Map<string, bigint>

/** Slot values by account. */
const groupSlots = (entries: Iterable<readonly [address: string, slot: string, value: bigint]>): Map<string, Slots> => {
	const accounts = new Map<string, Slots>()
	for (const [address, slot, value] of entries) {
		const slots = accounts.get(address) ?? new Map<string, bigint>()
		accounts.set(address, slots.set(slot, value))
	}
	return accounts
}

/** Accounts before an execution, from what it read, and after it, from what it wrote and paid. */
const touchedAccounts = (
	params: ExecuteParams,
	result: ExecuteResult,
	reads: HostReads,
	fee: bigint,
	delegated: Delegations["accounts"],
): ReadonlyMap<string, TouchedAccount> => {
	// Keys hold an address and a slot, each with its own 0x prefix.
	const slotsBefore = groupSlots([...reads.slots].map(([key, value]) => [key.slice(0, 42), key.slice(42), value]))
	const slotsAfter = groupSlots(
		(result.storageWrites ?? []).map(({ address, slot, value }) => [bytesToHex(address), bytesToHex(slot), value]),
	)
	const deleted = new Set((result.deletedAccounts ?? []).map(bytesToHex))
	const writes = new Map((result.accountWrites ?? []).map((write) => [bytesToHex(write.address), write]))
	const sender = bytesToHex(params.caller ?? new Uint8Array(20))

	const stateAfter = (address: string, before: AccountState): AccountState => {
		const write = writes.get(address)
		if (!write && deleted.has(address)) return NOTHING
		const kept = deleted.has(address) ? [] : before.storage
		return {
			nonce: write?.nonce ?? before.nonce,
			balance: write?.balance ?? before.balance,
			code: write?.code ?? before.code,
			storage: new Map([...kept, ...(slotsAfter.get(address) ?? [])]),
		}
	}
	const settled = (before: AccountState, after: AccountState): AccountState => {
		const nonce = (params.nonce ?? before.nonce) + 1n
		// A write leaves out the prepaid gas, of which the sender gets the rest back.
		const prepaid = writes.has(sender) ? (params.prepaidGas ?? 0n) : 0n
		return { ...after, nonce: after.nonce > nonce ? after.nonce : nonce, balance: after.balance + prepaid - fee }
	}

	// The execution read accounts with their delegations in place, and did not have to read every signer.
	const started = new Map([...[...delegated].map(([key, { after }]) => [key, after] as const), ...reads.accounts])
	return new Map(
		[...started].map(([address, account]) => {
			// A new contract writes slots without reading them first.
			const unread = [...(slotsAfter.get(address)?.keys() ?? [])].map((slot) => [slot, 0n] as const)
			const storage = new Map([...unread, ...(slotsBefore.get(address) ?? [])])
			const start = { ...account, storage }
			const after = stateAfter(address, start)
			return [
				address,
				{
					before: { ...(delegated.get(address)?.before ?? account), storage },
					after: address === sender ? settled(start, after) : after,
				},
			]
		}),
	)
}

const run = (
	node: TevmNodeShape,
	params: ExecuteParams,
	host: HostCallbacks,
	delegated: Delegations["accounts"],
	/** Gas limit, gas used, fee and first log of the transaction around the execution. */
	settle: (result: ExecuteResult) => { gas: bigint; gasUsed: bigint; fee: bigint; firstLog: number },
): Effect.Effect<TracedExecution, HandlerError> =>
	node.evm.executeAsync({ ...params, recordCalls: true }, host).pipe(
		Effect.mapError((cause) => new HandlerError({ message: cause.message, cause })),
		Effect.flatMap((result) => {
			const { call, reads } = result
			if (!call || !reads) return Effect.fail(new HandlerError({ message: "This EVM does not record calls" }))
			const { gas, gasUsed, fee, firstLog } = settle(result)
			return Effect.succeed({
				call: { ...call, gas, gasUsed },
				accounts: touchedAccounts(params, result, reads, fee, delegated),
				firstLog,
			})
		}),
	)

/** Trace a call as the transaction it describes, but without charging a fee. Without `to` it creates a contract. */
export const traceCallTree =
	(node: TevmNodeShape) =>
	(params: CallParams): Effect.Effect<TracedExecution, HandlerError | UnknownBlockError> =>
		Effect.gen(function* () {
			const { block, host, delegations } = yield* simulationTarget(node, params)
			const base = yield* buildExecuteParams({ ...params, data: params.data ?? "0x" }, "traceCall")
			const isCreate = params.to === undefined
			const costs = intrinsicGasCosts(
				{
					data: (isCreate ? base.bytecode : base.calldata) ?? new Uint8Array(0),
					isCreate,
					...(params.accessList ? { accessList: params.accessList } : {}),
					authorizationCount: params.authorizationList?.length ?? 0,
				},
				node.releaseSpec,
			)
			const requested = params.gas ?? DEFAULT_GAS
			const gas = requested > MAX_SIMULATION_GAS ? MAX_SIMULATION_GAS : requested
			if (gas < costs.minimum) {
				return yield* Effect.fail(
					new HandlerError({ message: `Gas limit ${gas} is below the intrinsic gas ${costs.minimum}` }),
				)
			}
			return yield* run(
				node,
				{
					...base,
					...warmList(params.accessList, delegations),
					...(isCreate ? { create: true } : {}),
					gas: gas - costs.standard,
					block,
				},
				host,
				delegations.accounts,
				({ gasUsed, refund = 0n }) => ({
					gas,
					gasUsed: chargedGas(costs, { gasUsed, refund: refund + delegations.refund }),
					fee: 0n,
					firstLog: 0,
				}),
			)
		})

/** Trace the original execution of a transaction. */
export const traceTransactionTree =
	(node: TevmNodeShape) =>
	(hash: string): Effect.Effect<TracedExecution, HandlerError | UnknownBlockError | TransactionNotFoundError> =>
		Effect.gen(function* () {
			const tx = yield* node.txPool.getTransaction(hash)
			const { execution, gasUsed } = tx
			// Only a transaction that entered the pool without running has no record.
			if (!execution || gasUsed === undefined) {
				return yield* Effect.fail(new HandlerError({ message: `Transaction ${hash} has no recorded execution` }))
			}
			const receipt = yield* node.txPool.getReceipt(hash).pipe(Effect.option)
			const firstLog = receipt._tag === "Some" ? (receipt.value.logs[0]?.logIndex ?? 0) : 0
			return yield* run(
				node,
				execution.params,
				hostFromReads(execution.reads),
				execution.delegated ?? NO_DELEGATIONS.accounts,
				() => ({
					gas: tx.gas,
					gasUsed,
					fee: gasUsed * (execution.params.gasPrice ?? 0n),
					firstLog,
				}),
			)
		})
