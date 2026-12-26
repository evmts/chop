import { Context, Effect, Layer } from "effect"
import { InvalidSnapshotError } from "./errors.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Tag for journal entry operations. */
export type ChangeTag = "Create" | "Update" | "Delete"

/** A single journal entry recording a state change. */
export interface JournalEntry<K, V> {
	readonly key: K
	/** Previous value before the change. null = key didn't exist before. */
	readonly previousValue: V | null
	readonly tag: ChangeTag
}

/** Opaque snapshot handle — unique even when two markers share a position. */
export type JournalSnapshot = number

/** Shape of the Journal service API. */
export interface JournalApi<K, V> {
	/** Record a state change in the journal. */
	readonly append: (entry: JournalEntry<K, V>) => Effect.Effect<void>
	/** Mark current position — returns a handle for restore/commit. */
	readonly snapshot: () => Effect.Effect<JournalSnapshot>
	/** Undo all entries after the snapshot, calling onRevert in reverse order. */
	readonly restore: (
		snapshot: JournalSnapshot,
		onRevert: (entry: JournalEntry<K, V>) => Effect.Effect<void>,
	) => Effect.Effect<void, InvalidSnapshotError>
	/** Discard the marker and release entries no surviving snapshot needs. */
	readonly commit: (snapshot: JournalSnapshot) => Effect.Effect<void, InvalidSnapshotError>
	/** Number of entries in the journal. */
	readonly size: () => Effect.Effect<number>
	/** Reset journal to empty state (entries + snapshots). */
	readonly clear: () => Effect.Effect<void>
}

// ---------------------------------------------------------------------------
// Service tag
// ---------------------------------------------------------------------------

/** Context tag for JournalService — uses string keys and unknown values. */
export class JournalService extends Context.Tag("JournalService")<JournalService, JournalApi<string, unknown>>() {}

// ---------------------------------------------------------------------------
// Layer — factory function for test isolation
// ---------------------------------------------------------------------------

/** Create a fresh JournalService layer. Factory function ensures isolation per test. */
export const JournalLive = (): Layer.Layer<JournalService> =>
	Layer.sync(JournalService, () => {
		const entries: JournalEntry<string, unknown>[] = []
		const snapshotStack: { id: number; position: number }[] = []
		let nextId = 0

		return {
			append: (entry) =>
				Effect.sync(() => {
					if (snapshotStack.length) entries.push(entry)
				}),

			snapshot: () =>
				Effect.sync(() => {
					const id = nextId++
					snapshotStack.push({ id, position: entries.length })
					return id
				}),

			restore: (snapshot, onRevert) =>
				Effect.gen(function* () {
					const idx = snapshotStack.findIndex((marker) => marker.id === snapshot)
					if (idx === -1) {
						return yield* Effect.fail(
							new InvalidSnapshotError({
								snapshotId: snapshot,
								message: `Snapshot ${snapshot} not found or already consumed`,
							}),
						)
					}
					// Pop this and all later snapshots
					const position = snapshotStack[idx]!.position
					snapshotStack.splice(idx)
					// Revert entries in reverse order
					while (entries.length > position) {
						const entry = entries.pop()
						if (entry !== undefined) {
							yield* onRevert(entry)
						}
					}
				}),

			commit: (snapshot) =>
				Effect.gen(function* () {
					const idx = snapshotStack.findIndex((marker) => marker.id === snapshot)
					if (idx === -1) {
						return yield* Effect.fail(
							new InvalidSnapshotError({
								snapshotId: snapshot,
								message: `Snapshot ${snapshot} not found or already consumed`,
							}),
						)
					}
					snapshotStack.splice(idx, 1)
					if (idx === 0) {
						const prefix = snapshotStack[0]?.position ?? entries.length
						entries.splice(0, prefix)
						for (const marker of snapshotStack) marker.position -= prefix
					}
				}),

			size: () => Effect.sync(() => entries.length),

			clear: () =>
				Effect.sync(() => {
					entries.length = 0
					snapshotStack.length = 0
				}),
		} satisfies JournalApi<string, unknown>
	})
