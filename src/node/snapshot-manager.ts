// Snapshot manager — maps RPC snapshot IDs to account and chain checkpoints
// with invalidation semantics (reverting snapshot N invalidates all snapshots > N).

import { Data, Effect } from "effect"
import type { HostAdapterShape } from "../evm/host-adapter.js"
import type { WorldStateSnapshot } from "../state/world-state.js"

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Error raised when reverting to a snapshot ID that doesn't exist or was invalidated. */
export class UnknownSnapshotError extends Data.TaggedError("UnknownSnapshotError")<{
	readonly snapshotId: number
}> {}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Shape of the SnapshotManager API. */
export interface SnapshotManagerApi {
	/** Take a snapshot. Returns a monotonically increasing snapshot ID (1, 2, 3...). */
	readonly take: () => Effect.Effect<number>
	/** Revert to a snapshot. Returns true on success. Invalidates all later snapshots. */
	readonly revert: (snapshotId: number) => Effect.Effect<boolean, UnknownSnapshotError>
	/** Invalidate saved snapshots after changing the funded account set. */
	readonly invalidate: () => Effect.Effect<void>
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a SnapshotManager backed by a HostAdapter.
 *
 * The node supplies a checkpoint for the chain and transaction indexes.
 * On revert, it restores the WorldState and invalidates all snapshots with IDs >= the
 * reverted one's ID.
 */
export const makeSnapshotManager = (
	hostAdapter: HostAdapterShape,
	checkpoint: Effect.Effect<Effect.Effect<void>> = Effect.succeed(Effect.void),
): SnapshotManagerApi => {
	let nextId = 1
	const snapshots = new Map<number, { world: WorldStateSnapshot; restore: Effect.Effect<void> }>()

	return {
		invalidate: () => Effect.sync(() => snapshots.clear()),
		take: () =>
			Effect.gen(function* () {
				const wsSnap = yield* hostAdapter.snapshot()
				const id = nextId++
				snapshots.set(id, { world: wsSnap, restore: yield* checkpoint })
				return id
			}),

		revert: (snapshotId) =>
			Effect.gen(function* () {
				const saved = snapshots.get(snapshotId)
				if (saved === undefined) {
					return yield* Effect.fail(new UnknownSnapshotError({ snapshotId }))
				}

				// Restore world state
				yield* hostAdapter
					.restore(saved.world)
					.pipe(Effect.catchTag("InvalidSnapshotError", () => Effect.fail(new UnknownSnapshotError({ snapshotId }))))

				yield* saved.restore

				// Invalidate this snapshot and all later ones
				for (const id of [...snapshots.keys()]) {
					if (id >= snapshotId) {
						snapshots.delete(id)
					}
				}

				return true as boolean
			}),
	} satisfies SnapshotManagerApi
}
