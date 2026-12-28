import { Effect } from "effect"

/** Keeps changes to a node apart from each other and from code that is reading it. Not re-entrant. */
export interface StateLock {
	/** Run a change alone: no other change and no shared reader overlaps it. */
	readonly exclusive: <A, E, R>(change: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
	/** Run a read against one state from start to end. Shared readers overlap each other. */
	readonly shared: <A, E, R>(read: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

const MAX_READERS = 1024

export const makeStateLock: Effect.Effect<StateLock> = Effect.gen(function* () {
	// Everyone enters through the gate. A waiting change holds it, so a stream of readers cannot starve it.
	const gate = yield* Effect.makeSemaphore(1)
	const readers = yield* Effect.makeSemaphore(MAX_READERS)
	return {
		exclusive: (change) => gate.withPermits(1)(readers.withPermits(MAX_READERS)(change)),
		shared: (read) =>
			Effect.acquireUseRelease(
				gate.withPermits(1)(readers.take(1)),
				() => read,
				() => readers.release(1),
			),
	}
})
