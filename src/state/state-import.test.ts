import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { ForkWorldStateTest } from "../node/fork/fork-state.js"
import { EMPTY_ACCOUNT } from "./account.js"
import { WorldStateService, WorldStateTest } from "./world-state.js"

const a = `0x${"11".repeat(20)}`
const b = `0x${"22".repeat(20)}`
const k = `0x${"00".repeat(32)}`
const other = `0x${"ff".repeat(32)}`
const entry = (n: number) => ({ balance: String(n), nonce: String(n), code: "0x6000", storage: { [k]: String(n) } })

for (const [label, layer] of [
	["local", WorldStateTest],
	[
		"fork",
		ForkWorldStateTest({ blockNumber: 12n }, { eth_getBalance: "0x63", eth_getCode: "0x", eth_getStorageAt: "0x7" }),
	],
] as const) {
	describe(`${label} state imports`, () => {
		it.effect("reverts an import that adds accounts and overwrites slots", () =>
			Effect.gen(function* () {
				const ws = yield* WorldStateService
				yield* ws.setAccount(a, EMPTY_ACCOUNT)
				yield* ws.setStorage(a, k, 0n)
				yield* ws.setStorage(a, other, 42n)
				const before = yield* ws.dumpState()
				const snap = yield* ws.snapshot()
				yield* ws.loadState({ [a]: entry(1), [b]: entry(2) })
				expect(yield* ws.getStorage(a, other)).toBe(42n)
				yield* ws.restore(snap)
				expect(yield* ws.dumpState()).toEqual(before)
			}).pipe(Effect.provide(layer)),
		)
		it.effect("restores each nested import even after later writes", () =>
			Effect.gen(function* () {
				const ws = yield* WorldStateService
				const first = yield* ws.snapshot()
				yield* ws.loadState({ [a]: entry(1) })
				const second = yield* ws.snapshot()
				yield* ws.loadState({ [a]: entry(2) })
				yield* ws.setStorage(a, k, 3n)
				yield* ws.restore(second)
				expect(yield* ws.getStorage(a, k)).toBe(1n)
				yield* ws.restore(first)
				expect(yield* ws.dumpState()).toEqual({})
			}).pipe(Effect.provide(layer)),
		)
		it.effect("restores a deletion marker instead of exposing a remote account", () =>
			Effect.gen(function* () {
				const ws = yield* WorldStateService
				yield* ws.setAccount(a, EMPTY_ACCOUNT)
				yield* ws.deleteAccount(a)
				const snap = yield* ws.snapshot()
				yield* ws.loadState({ [a]: entry(3) })
				yield* ws.restore(snap)
				expect((yield* ws.getAccount(a)).balance).toBe(0n)
				expect(yield* ws.getStorage(a, k)).toBe(0n)
			}).pipe(Effect.provide(layer)),
		)
		it.effect("keeps outer rollback available after committing an inner import", () =>
			Effect.gen(function* () {
				const ws = yield* WorldStateService
				const snap = yield* ws.snapshot()
				yield* ws.loadState({ [a]: entry(4) })
				const inner = yield* ws.snapshot()
				yield* ws.loadState({ [b]: entry(5) })
				yield* ws.commit(inner)
				expect((yield* ws.getAccount(b)).balance).toBe(5n)
				yield* ws.restore(snap)
				expect(yield* ws.dumpState()).toEqual({})
			}).pipe(Effect.provide(layer)),
		)
		for (const code of ["0xgg", "0x1z", "0xg1", "0x00ff0!", "0x+1", "0x 1", "0x00\n0", "zz", "0x0"]) {
			it.effect(`rejects invalid bytecode ${JSON.stringify(code)} before publishing any account`, () =>
				Effect.gen(function* () {
					const ws = yield* WorldStateService
					yield* ws.loadState({ [a]: entry(1) })
					const before = yield* ws.dumpState()
					const exit = yield* Effect.exit(ws.loadState({ [a]: entry(5), [b]: { ...entry(6), code } }))
					expect(exit._tag).toBe("Failure")
					expect(yield* ws.dumpState()).toEqual(before)
				}).pipe(Effect.provide(layer)),
			)
		}
		it.effect("accepts empty and mixed-case hex bytecode with or without a prefix", () =>
			Effect.gen(function* () {
				const ws = yield* WorldStateService
				for (const code of ["", "0x", "0xaB00Ff", "aB00Ff"]) {
					yield* ws.loadState({ [a]: { ...entry(1), code } })
					expect((yield* ws.dumpState())[a]?.code).toBe(code.length > 2 ? "0xab00ff" : "0x")
				}
			}).pipe(Effect.provide(layer)),
		)
		it.effect("decodes the entire import before writing any part", () =>
			Effect.gen(function* () {
				const ws = yield* WorldStateService
				const bad = { ...entry(6), storage: { [k]: "bad value" } }
				const exit = yield* Effect.exit(ws.loadState({ [a]: entry(5), [b]: bad }))
				expect(exit._tag).toBe("Failure")
				expect(yield* ws.dumpState()).toEqual({})
			}).pipe(Effect.provide(layer)),
		)
	})
}
