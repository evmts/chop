// Reads state as it was at an earlier point of the journal, without undoing anything.

import type { Account } from "./account.js"
import type { JournalEntry } from "./journal.js"

/** Local state, before any fallback to an empty account or to a fork's upstream. */
export interface Overlay {
	readonly account: (address: string) => Account | undefined
	readonly slot: (address: string, slot: string) => bigint | undefined
	readonly deleted: (address: string) => boolean
}

/** One account as it was before a bulk import. */
export interface PriorOverlay {
	readonly address: string
	readonly account: Account | undefined
	readonly slots: Map<string, bigint> | undefined
	/** The import replaced the slot map, so `slots` never changes again. */
	readonly detached: boolean
	readonly deleted: boolean
}

/** Keep the oldest value. Later entries describe changes to values that this point never had. */
const keepFirst = <K, V>(map: Map<K, V>, key: K, value: V): void => {
	if (!map.has(key)) map.set(key, value)
}

/**
 * Build the overlay as it was before `entries`, the changes made since then in order.
 * Everything they leave alone reads from `live`, so use the result before the next change.
 */
export const overlayBefore = (entries: readonly JournalEntry<string, unknown>[], live: Overlay): Overlay => {
	const accounts = new Map<string, Account | undefined>()
	const deleted = new Map<string, boolean>()
	const slots = new Map<string, Map<string, bigint | undefined>>()
	/** Whole slot maps that a deletion or an import took out of use. */
	const detached = new Map<string, ReadonlyMap<string, bigint> | undefined>()

	for (const { key, tag, previousValue } of entries) {
		if (key === "loadState") {
			for (const prior of previousValue as readonly PriorOverlay[]) {
				keepFirst(accounts, prior.address, prior.account)
				keepFirst(deleted, prior.address, prior.deleted)
				if (prior.detached) keepFirst(detached, prior.address, prior.slots)
			}
			continue
		}
		const [kind, address = "", slot = ""] = key.split(":")
		if (kind === "storage") {
			// After a deletion or an import, entries describe a newer slot map.
			if (detached.has(address)) continue
			const known = slots.get(address) ?? new Map<string, bigint | undefined>()
			keepFirst(known, slot, (previousValue as bigint | null) ?? undefined)
			slots.set(address, known)
		} else if (kind === "deleted") {
			keepFirst(deleted, address, previousValue !== null)
		} else if (tag === "Delete" && previousValue !== null && "slots" in (previousValue as object)) {
			const removed = previousValue as { account: Account | null; slots: Map<string, bigint> | undefined }
			keepFirst(accounts, address, removed.account ?? undefined)
			keepFirst(detached, address, removed.slots)
		} else {
			keepFirst(accounts, address, (previousValue as Account | null) ?? undefined)
		}
	}

	return {
		account: (address) => (accounts.has(address) ? accounts.get(address) : live.account(address)),
		deleted: (address) => deleted.get(address) ?? live.deleted(address),
		slot: (address, slot) => {
			const changed = slots.get(address)
			if (changed?.has(slot)) return changed.get(slot)
			return detached.has(address) ? detached.get(address)?.get(slot) : live.slot(address, slot)
		},
	}
}
