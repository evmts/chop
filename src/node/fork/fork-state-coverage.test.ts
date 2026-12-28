import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import type { Account } from "../../state/account.js"
import { type WorldStateApi, WorldStateService } from "../../state/world-state.js"
import { ForkWorldStateTest } from "./fork-state.js"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const addr1 = "0x0000000000000000000000000000000000000001"
const slot1 = "0x0000000000000000000000000000000000000000000000000000000000000001"

const makeAccount = (overrides: Partial<Account> = {}): Account => ({
	nonce: overrides.nonce ?? 1n,
	balance: overrides.balance ?? 1000n,
	codeHash: overrides.codeHash ?? new Uint8Array(32),
	code: overrides.code ?? new Uint8Array(0),
})

// ---------------------------------------------------------------------------
// clearState
// ---------------------------------------------------------------------------

describe("ForkWorldState — clearState", () => {
	it.effect("clearState removes all local accounts and storage", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService

			// Set some accounts and storage
			yield* ws.setAccount(addr1, makeAccount({ balance: 500n }))
			yield* ws.setStorage(addr1, slot1, 42n)
			expect((yield* ws.getAccount(addr1)).balance).toBe(500n)
			expect(yield* ws.getStorage(addr1, slot1)).toBe(42n)

			// Clear state
			yield* ws.clearState()

			// After clear, should fall through to remote (which returns 0)
			const after = yield* ws.getAccount(addr1)
			expect(after.balance).toBe(0n)
			expect(after.nonce).toBe(0n)
		}).pipe(Effect.provide(ForkWorldStateTest({ blockNumber: 100n }))),
	)

	it.effect("clearState followed by set works correctly", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService

			yield* ws.setAccount(addr1, makeAccount({ balance: 100n }))
			yield* ws.clearState()

			// Set again after clear
			yield* ws.setAccount(addr1, makeAccount({ balance: 999n }))
			expect((yield* ws.getAccount(addr1)).balance).toBe(999n)
		}).pipe(Effect.provide(ForkWorldStateTest({ blockNumber: 100n }))),
	)

	it.effect("clearState also clears deleted state", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService

			// Set then delete
			yield* ws.setAccount(addr1, makeAccount({ balance: 100n }))
			yield* ws.deleteAccount(addr1)
			expect((yield* ws.getAccount(addr1)).balance).toBe(0n)

			// Clear state (should reset deleted set too)
			yield* ws.clearState()

			// After clear, account should fall through to remote (0)
			const after = yield* ws.getAccount(addr1)
			expect(after.balance).toBe(0n)
		}).pipe(Effect.provide(ForkWorldStateTest({ blockNumber: 100n }))),
	)
})

// ---------------------------------------------------------------------------
// dumpState / loadState
// ---------------------------------------------------------------------------

describe("ForkWorldState — dumpState / loadState", () => {
	it.effect("dumpState captures current state", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService

			yield* ws.setAccount(addr1, makeAccount({ balance: 777n, nonce: 3n }))
			yield* ws.setStorage(addr1, slot1, 42n)

			const dump = yield* ws.dumpState()
			expect(dump).toBeDefined()
			expect(typeof dump).toBe("object")
			// WorldStateDump is Record<string, SerializedAccount> (flat map)
			expect(dump[addr1]).toBeDefined()
			expect(dump[addr1]?.balance).toBe("0x309")
			expect(dump[addr1]?.nonce).toBe("0x3")
		}).pipe(Effect.provide(ForkWorldStateTest({ blockNumber: 100n }))),
	)

	it.effect("loadState restores dumped state", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService

			// Set up some state
			yield* ws.setAccount(addr1, makeAccount({ balance: 777n, nonce: 3n }))
			yield* ws.setStorage(addr1, slot1, 42n)

			// Dump
			const dump = yield* ws.dumpState()

			// Clear
			yield* ws.clearState()
			expect((yield* ws.getAccount(addr1)).balance).toBe(0n)

			// Load
			yield* ws.loadState(dump)

			// Should be restored
			const restored = yield* ws.getAccount(addr1)
			expect(restored.balance).toBe(777n)
			expect(restored.nonce).toBe(3n)
		}).pipe(Effect.provide(ForkWorldStateTest({ blockNumber: 100n }))),
	)

	it.effect("dumpState with storage captures storage slots", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService
			const slot2 = "0x0000000000000000000000000000000000000000000000000000000000000002"

			yield* ws.setAccount(addr1, makeAccount({ balance: 100n }))
			yield* ws.setStorage(addr1, slot1, 42n)
			yield* ws.setStorage(addr1, slot2, 99n)

			const dump = yield* ws.dumpState()
			expect(dump[addr1]?.storage).toBeDefined()
			expect(Object.keys(dump[addr1]?.storage ?? {}).length).toBe(2)
		}).pipe(Effect.provide(ForkWorldStateTest({ blockNumber: 100n }))),
	)
})

// ---------------------------------------------------------------------------
// ForkWorldStateTest — fallback path when no mock response matches
// ---------------------------------------------------------------------------

describe("ForkWorldStateTest — request fallback to 0x0", () => {
	it.effect("getStorage falls back to 0x0 when no mock response provided", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService

			// Ensure account exists
			yield* ws.setAccount(addr1, makeAccount())

			// getStorage calls request() — no eth_getStorageAt mock provided
			const value = yield* ws.getStorage(addr1, slot1)
			expect(value).toBe(0n) // falls back to "0x0"
		}).pipe(Effect.provide(ForkWorldStateTest({ blockNumber: 100n }))),
	)
})

describe("ForkWorldState: restore returns to the snapshot", () => {
	const Remote = ForkWorldStateTest({ blockNumber: 100n }, { eth_getBalance: "0x64", eth_getStorageAt: "0x3" })
	const read = (ws: WorldStateApi) => Effect.all([ws.getAccount(addr1), ws.getStorage(addr1, slot1)])

	it.effect("keeps slots written before the snapshot to an account known only remotely", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService
			// A transaction that calls a forked contract writes its slots without a local account
			yield* ws.setStorage(addr1, slot1, 42n)
			const before = yield* read(ws)
			const snap = yield* ws.snapshot()
			yield* ws.setAccount(addr1, makeAccount())
			yield* ws.setStorage(addr1, slot1, 43n)

			yield* ws.restore(snap)
			expect(before[1]).toBe(42n)
			expect(yield* read(ws)).toEqual(before)
		}).pipe(Effect.provide(Remote)),
	)

	it.effect("brings back the slots of a deleted account, also after it was created again", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService
			yield* ws.setAccount(addr1, makeAccount({ balance: 500n }))
			yield* ws.setStorage(addr1, slot1, 42n)
			const before = yield* read(ws)
			for (const recreate of [false, true]) {
				const snap = yield* ws.snapshot()
				yield* ws.deleteAccount(addr1)
				expect(yield* ws.getStorage(addr1, slot1)).toBe(0n)
				if (recreate) {
					yield* ws.setAccount(addr1, makeAccount())
					yield* ws.setStorage(addr1, slot1, 43n)
				}
				yield* ws.restore(snap)
				expect(yield* read(ws)).toEqual(before)
			}
		}).pipe(Effect.provide(Remote)),
	)

	it.effect("keeps an account deleted when it was deleted before the snapshot", () =>
		Effect.gen(function* () {
			const ws = yield* WorldStateService
			// Read it first, so that the remote account is cached
			expect((yield* ws.getAccount(addr1)).balance).toBe(100n)
			yield* ws.deleteAccount(addr1)
			const before = yield* read(ws)
			for (const change of [ws.setAccount(addr1, makeAccount()), ws.deleteAccount(addr1)]) {
				const snap = yield* ws.snapshot()
				yield* change
				yield* ws.restore(snap)
				expect(yield* read(ws)).toEqual(before)
			}
			expect(before[0].balance).toBe(0n)
			expect(before[1]).toBe(0n)
		}).pipe(Effect.provide(Remote)),
	)
})
