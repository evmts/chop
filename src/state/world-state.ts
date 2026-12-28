import { Context, Effect, Layer } from "effect"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import { ConversionError } from "../evm/errors.js"
import { type Account, EMPTY_ACCOUNT, EMPTY_CODE_HASH } from "./account.js"
import { type InvalidSnapshotError, MissingAccountError } from "./errors.js"
import { type Overlay, overlayBefore, type PriorOverlay } from "./history.js"
import { type JournalApi, type JournalEntry, JournalLive, JournalService } from "./journal.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface DeletedAccount {
	readonly account: Account
	readonly slots: Map<string, bigint> | undefined
}

/** Opaque snapshot handle — delegates to JournalSnapshot. */
export type WorldStateSnapshot = number

/** Serialized account for state dump/load. */
export interface SerializedAccount {
	readonly nonce: string // hex
	readonly balance: string // hex
	readonly code: string // hex
	readonly storage: Record<string, string> // slot → value (hex)
}

/** Serialized world state for anvil_dumpState / anvil_loadState. */
export type WorldStateDump = Record<string, SerializedAccount>

/** Shared by the local world and fork overlay. Never materialize the upstream cache. */
export const makeStateLoader = (
	journal: JournalApi<string, unknown>,
	accounts: Map<string, Account>,
	storage: Map<string, Map<string, bigint>>,
	deleted?: Set<string>,
) => ({
	loadState: (dump: WorldStateDump) =>
		Effect.gen(function* () {
			// Stage all conversions before publishing any change or touching the journal.
			const changes = Object.entries(dump).map(([address, serialized]) => {
				// parseInt accepts a valid prefix of a byte, so check every digit before conversion.
				const code = serialized.code
				if (typeof code !== "string" || /[^0-9a-fA-F]/.test(code.startsWith("0x") ? code.slice(2) : code)) {
					throw new ConversionError({ message: "Invalid hex bytecode in state import" })
				}
				const account: Account = {
					nonce: BigInt(serialized.nonce),
					balance: BigInt(serialized.balance),
					code: hexToBytes(code),
					codeHash: EMPTY_CODE_HASH,
				}
				const entries = Object.entries(serialized.storage ?? {})
				// Detach only maps that will be written. The old map is the undo image.
				const slots = entries.length ? new Map(storage.get(address)) : undefined
				for (const [slot, value] of entries) slots?.set(slot, BigInt(value))
				return { address, account, slots }
			})
			if (changes.length === 0) return
			const previousValue: PriorOverlay[] = changes.map(({ address, slots }) => ({
				address,
				account: accounts.get(address),
				slots: storage.get(address),
				detached: slots !== undefined,
				deleted: deleted?.has(address) ?? false,
			}))
			yield* journal.append({ key: "loadState", tag: "Update", previousValue }, { onlyIfSnapshotted: true })
			for (const { address, account, slots } of changes) {
				accounts.set(address, account)
				deleted?.delete(address)
				if (slots) storage.set(address, slots)
			}
		}).pipe(Effect.uninterruptible),

	undo: (previousValue: unknown) => {
		for (const prior of previousValue as PriorOverlay[]) {
			const { address, account, slots } = prior
			if (account) accounts.set(address, account)
			else accounts.delete(address)
			if (slots) storage.set(address, slots)
			else storage.delete(address)
			if (prior.deleted) deleted?.add(address)
			else deleted?.delete(address)
		}
	},
})

/** Accounts and storage at one point in time. */
export interface WorldStateReader {
	/** Get account at address. Returns EMPTY_ACCOUNT for non-existent addresses. */
	readonly getAccount: (address: string) => Effect.Effect<Account>
	/** Get storage value at address + slot. Returns 0n for non-existent slots. */
	readonly getStorage: (address: string, slot: string) => Effect.Effect<bigint>
}

/** Shape of the WorldState service API. */
export interface WorldStateApi extends WorldStateReader {
	/** Set account at address. */
	readonly setAccount: (address: string, account: Account) => Effect.Effect<void>
	/** Delete account and its storage. */
	readonly deleteAccount: (address: string) => Effect.Effect<void>
	/** Set storage value. Fails if account doesn't exist. */
	readonly setStorage: (address: string, slot: string, value: bigint) => Effect.Effect<void, MissingAccountError>
	/** Mark the current state, so `at` can read it after later changes. */
	readonly mark: () => Effect.Effect<number>
	/** Read the state at a mark. The reader is valid until the next change. */
	readonly at: (mark: number) => Effect.Effect<WorldStateReader>
	/** Create a snapshot for later restore/commit. */
	readonly snapshot: () => Effect.Effect<WorldStateSnapshot>
	/** Restore state to snapshot, undoing all changes after the snapshot. */
	readonly restore: (snapshot: WorldStateSnapshot) => Effect.Effect<void, InvalidSnapshotError>
	/** Commit snapshot — keep changes but discard the snapshot marker. */
	readonly commit: (snapshot: WorldStateSnapshot) => Effect.Effect<void, InvalidSnapshotError>
	/** Dump all account and storage state as serializable JSON. */
	readonly dumpState: () => Effect.Effect<WorldStateDump>
	/** Load serialized state into the world state (merges with existing). */
	readonly loadState: (dump: WorldStateDump) => Effect.Effect<void>
	/** Clear all accounts and storage. */
	readonly clearState: () => Effect.Effect<void>
}

// ---------------------------------------------------------------------------
// Service tag
// ---------------------------------------------------------------------------

/** Context tag for WorldStateService. */
export class WorldStateService extends Context.Tag("WorldState")<WorldStateService, WorldStateApi>() {}

// ---------------------------------------------------------------------------
// Layer — depends on JournalService
// ---------------------------------------------------------------------------

/** Live layer that requires JournalService in its context. */
export const WorldStateLive: Layer.Layer<WorldStateService, never, JournalService> = Layer.effect(
	WorldStateService,
	Effect.gen(function* () {
		const journal = yield* JournalService

		const accounts = new Map<string, Account>()
		const storage = new Map<string, Map<string, bigint>>()

		const imports = makeStateLoader(journal, accounts, storage)
		const revertSlot = (entry: JournalEntry<string, unknown>): void => {
			// key format: "storage:<address>:<slot>"
			const rest = entry.key.slice(8)
			const colonIdx = rest.indexOf(":")
			const addr = rest.slice(0, colonIdx)
			const slot = rest.slice(colonIdx + 1)
			if (entry.previousValue === null) {
				const addrStorage = storage.get(addr)
				addrStorage?.delete(slot)
			} else {
				const addrStorage = storage.get(addr) ?? new Map<string, bigint>()
				addrStorage.set(slot, entry.previousValue as bigint)
				storage.set(addr, addrStorage)
			}
		}
		const revertEntry = (entry: JournalEntry<string, unknown>): Effect.Effect<void> =>
			Effect.sync(() => {
				if (entry.key === "loadState") {
					imports.undo(entry.previousValue)
				} else if (entry.key.startsWith("account:")) {
					const addr = entry.key.slice(8)
					if (entry.tag === "Delete") {
						const { account, slots } = entry.previousValue as DeletedAccount
						accounts.set(addr, account)
						if (slots !== undefined) storage.set(addr, slots)
					} else if (entry.previousValue === null) {
						accounts.delete(addr)
						storage.delete(addr)
					} else {
						accounts.set(addr, entry.previousValue as Account)
					}
				} else if (entry.key.startsWith("storage:")) {
					revertSlot(entry)
				}
			})

		const live: Overlay = {
			account: (address) => accounts.get(address),
			slot: (address, slot) => storage.get(address)?.get(slot),
			deleted: () => false,
		}
		const reader = ({ account, slot }: Overlay): WorldStateReader => ({
			getAccount: (address) => Effect.sync(() => account(address) ?? EMPTY_ACCOUNT),
			getStorage: (address, key) => Effect.sync(() => slot(address, key) ?? 0n),
		})

		return {
			...reader(live),

			mark: () => journal.mark(),

			at: (mark) => Effect.map(journal.since(mark), (entries) => reader(overlayBefore(entries, live))),

			setAccount: (address, account) =>
				Effect.gen(function* () {
					const previous = accounts.get(address) ?? null
					yield* journal.append({
						key: `account:${address}`,
						previousValue: previous,
						tag: previous === null ? "Create" : "Update",
					})
					accounts.set(address, account)
				}),

			deleteAccount: (address) =>
				Effect.gen(function* () {
					const previous = accounts.get(address) ?? null
					if (previous !== null) {
						yield* journal.append({
							key: `account:${address}`,
							// The detached map stays untouched when the address is re-created.
							previousValue: { account: previous, slots: storage.get(address) } satisfies DeletedAccount,
							tag: "Delete",
						})
						accounts.delete(address)
						storage.delete(address)
					}
				}),

			setStorage: (address, slot, value) =>
				Effect.gen(function* () {
					if (!accounts.has(address)) {
						return yield* Effect.fail(new MissingAccountError({ address }))
					}
					const addrStorage = storage.get(address) ?? new Map<string, bigint>()
					const previous = addrStorage.get(slot) ?? null
					yield* journal.append({
						key: `storage:${address}:${slot}`,
						previousValue: previous,
						tag: previous === null ? "Create" : "Update",
					})
					addrStorage.set(slot, value)
					storage.set(address, addrStorage)
				}),

			snapshot: () => journal.snapshot(),

			restore: (snap) => journal.restore(snap, revertEntry),

			commit: (snap) => journal.commit(snap),

			dumpState: () =>
				Effect.sync(() => {
					const dump: WorldStateDump = {}
					for (const [address, account] of accounts) {
						const acctStorage: Record<string, string> = {}
						const addrStorage = storage.get(address)
						if (addrStorage) {
							for (const [slot, value] of addrStorage) {
								acctStorage[slot] = `0x${value.toString(16)}`
							}
						}
						dump[address] = {
							nonce: `0x${account.nonce.toString(16)}`,
							balance: `0x${account.balance.toString(16)}`,
							code: bytesToHex(account.code),
							storage: acctStorage,
						}
					}
					return dump
				}),

			loadState: imports.loadState,

			clearState: () =>
				Effect.sync(() => {
					accounts.clear()
					storage.clear()
				}).pipe(Effect.zipRight(journal.clear())),
		} satisfies WorldStateApi
	}),
)

// ---------------------------------------------------------------------------
// Test layer — self-contained with internal JournalService
// ---------------------------------------------------------------------------

/** Self-contained test layer (includes fresh JournalService). */
export const WorldStateTest: Layer.Layer<WorldStateService> = WorldStateLive.pipe(Layer.provide(JournalLive()))
