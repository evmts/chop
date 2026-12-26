import { Context, Effect, Layer } from "effect"
import type { Account } from "../state/account.js"
import type { InvalidSnapshotError, MissingAccountError } from "../state/errors.js"
import type { WorldStateDump, WorldStateSnapshot } from "../state/world-state.js"
import { WorldStateService, WorldStateTest } from "../state/world-state.js"
import { bigintToBytes32, bytesToBigint, bytesToHex } from "./conversions.js"
import { WasmExecutionError } from "./errors.js"
import type { ExecuteParams, HostCallbacks } from "./wasm.js"

// ---------------------------------------------------------------------------
// Service shape
// ---------------------------------------------------------------------------

/** Shape of the HostAdapter service — bridges EVM WASM to WorldState. */
export interface HostAdapterShape {
	/**
	 * HostCallbacks object wired to WorldState for EvmWasmService.executeAsync().
	 * The callbacks convert between Uint8Array (WASM convention) and
	 * string/bigint (WorldState convention).
	 */
	readonly hostCallbacks: HostCallbacks

	/** Get account by byte address. Returns EMPTY_ACCOUNT for non-existent. */
	readonly getAccount: (address: Uint8Array) => Effect.Effect<Account>
	/** Set account at byte address. */
	readonly setAccount: (address: Uint8Array, account: Account) => Effect.Effect<void>
	/** Delete account at byte address. */
	readonly deleteAccount: (address: Uint8Array) => Effect.Effect<void>
	/** Get storage value by byte address + slot. Returns bigint. */
	readonly getStorage: (address: Uint8Array, slot: Uint8Array) => Effect.Effect<bigint>
	/** Set storage value. Fails if account doesn't exist. */
	readonly setStorage: (
		address: Uint8Array,
		slot: Uint8Array,
		value: bigint,
	) => Effect.Effect<void, MissingAccountError>

	/** Create a snapshot for later restore/commit. Delegates to WorldState. */
	readonly snapshot: () => Effect.Effect<WorldStateSnapshot>
	/** Restore state to snapshot. Delegates to WorldState. */
	readonly restore: (snap: WorldStateSnapshot) => Effect.Effect<void, InvalidSnapshotError>
	/** Commit snapshot — keep changes. Delegates to WorldState. */
	readonly commit: (snap: WorldStateSnapshot) => Effect.Effect<void, InvalidSnapshotError>

	/** Dump all world state as serializable JSON. */
	readonly dumpState: () => Effect.Effect<WorldStateDump>
	/** Load serialized state into the world state. */
	readonly loadState: (dump: WorldStateDump) => Effect.Effect<void>
	/** Clear all accounts and storage. */
	readonly clearState: () => Effect.Effect<void>
}

// ---------------------------------------------------------------------------
// Service tag
// ---------------------------------------------------------------------------

/** Context tag for the HostAdapter service. */
export class HostAdapterService extends Context.Tag("HostAdapter")<HostAdapterService, HostAdapterShape>() {}

// ---------------------------------------------------------------------------
// Live layer — depends on WorldStateService
// ---------------------------------------------------------------------------

/** Live layer that wires HostCallbacks to WorldStateService. */
export const HostAdapterLive: Layer.Layer<HostAdapterService, never, WorldStateService> = Layer.effect(
	HostAdapterService,
	Effect.gen(function* () {
		const worldState = yield* WorldStateService

		const hostCallbacks: HostCallbacks = {
			onStorageRead: (address: Uint8Array, slot: Uint8Array) =>
				Effect.gen(function* () {
					const addrHex = bytesToHex(address)
					const slotHex = bytesToHex(slot)
					const value = yield* worldState.getStorage(addrHex, slotHex)
					return bigintToBytes32(value)
				}).pipe(
					Effect.catchAll((cause) => Effect.fail(new WasmExecutionError({ message: "Storage read failed", cause }))),
				),

			onBalanceRead: (address: Uint8Array) =>
				Effect.gen(function* () {
					const addrHex = bytesToHex(address)
					const account = yield* worldState.getAccount(addrHex)
					return bigintToBytes32(account.balance)
				}).pipe(
					Effect.catchAll((cause) => Effect.fail(new WasmExecutionError({ message: "Balance read failed", cause }))),
				),
		}

		return {
			hostCallbacks,

			getAccount: (address) => worldState.getAccount(bytesToHex(address)),

			setAccount: (address, account) => worldState.setAccount(bytesToHex(address), account),

			deleteAccount: (address) => worldState.deleteAccount(bytesToHex(address)),

			getStorage: (address, slot) => worldState.getStorage(bytesToHex(address), bytesToHex(slot)),

			setStorage: (address, slot, value) => worldState.setStorage(bytesToHex(address), bytesToHex(slot), value),

			snapshot: () => worldState.snapshot(),

			restore: (snap) => worldState.restore(snap),

			commit: (snap) => worldState.commit(snap),

			dumpState: () => worldState.dumpState(),

			loadState: (dump) => worldState.loadState(dump),

			clearState: () => worldState.clearState(),
		} satisfies HostAdapterShape
	}),
)

// ---------------------------------------------------------------------------
// Test layer — self-contained with internal WorldStateService
// ---------------------------------------------------------------------------

/** Self-contained test layer (includes fresh WorldStateService + JournalService). */
export const HostAdapterTest: Layer.Layer<HostAdapterService> = HostAdapterLive.pipe(Layer.provide(WorldStateTest))

/**
 * BALANCE sees the transfer and the up-front gas payment while code runs.
 * Scope those deltas to reads in this frame. Only the transaction handler
 * commits the actual transfer and the final gas charge after execution.
 */
export const frameBalances = (
	host: HostCallbacks,
	frame: Pick<ExecuteParams, "address" | "caller" | "value">,
	prepaidGas = 0n,
): HostCallbacks => {
	const read = host.onBalanceRead
	const value = frame.value ? bytesToBigint(frame.value) : 0n
	if (!read || !frame.address || (value === 0n && prepaidGas === 0n)) return host
	const target = bytesToHex(frame.address)
	const sender = bytesToHex(frame.caller ?? new Uint8Array(20))
	return {
		...host,
		onBalanceRead: (address) => {
			const key = bytesToHex(address)
			const credit = key === target ? value : 0n
			const debit = key === sender ? value + prepaidGas : 0n
			if (credit === debit) return read(address)
			return read(address).pipe(
				Effect.flatMap((bytes) => {
					const adjusted = bytesToBigint(bytes) + credit - debit
					return adjusted < 0n
						? Effect.fail(new WasmExecutionError({ message: "Insufficient balance for simulated transfer" }))
						: Effect.succeed(bigintToBytes32(adjusted))
				}),
			)
		},
	}
}
