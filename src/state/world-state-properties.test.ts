import { Effect } from "effect"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { EMPTY_CODE_HASH } from "./account.js"
import { type WorldStateApi, type WorldStateDump, WorldStateService, WorldStateTest } from "./world-state.js"

// Model-based properties for the journaled world state. The oracle never replays a journal:
// it takes a full copy of a plain Map at every snapshot and swaps the copy back on restore.
//
// Replay a failure with the seed and path that fast-check prints:
//   FC_SEED=<seed> FC_PATH=<path> bunx vitest run src/state/world-state-properties.test.ts -t "<test name>"

const { FC_SEED, FC_PATH } = process.env
const budget = (numRuns: number) => ({
	numRuns,
	seed: FC_SEED === undefined ? 20261224 : Number(FC_SEED),
	...(FC_PATH === undefined ? {} : { path: FC_PATH }),
})

interface ModelAccount {
	readonly nonce: bigint
	readonly balance: bigint
	readonly code: Uint8Array
	readonly storage: Map<string, bigint>
}
type Model = Map<string, ModelAccount>

type Command =
	| {
			readonly kind: "setAccount"
			readonly address: string
			readonly nonce: bigint
			readonly balance: bigint
			readonly code: Uint8Array
	  }
	| { readonly kind: "setStorage"; readonly address: string; readonly slot: string; readonly value: bigint }
	| { readonly kind: "import"; readonly address: string; readonly slot: string; readonly value: bigint }
	| { readonly kind: "deleteAccount"; readonly address: string }
	| { readonly kind: "snapshot" }
	| { readonly kind: "restore"; readonly pick: number }
	| { readonly kind: "commit"; readonly pick: number }

// Small key domains make overwrites, re-creation and nested reverts of the same key likely.
const address = fc.constantFrom(`0x${"11".repeat(20)}`, `0x${"22".repeat(20)}`, `0x${"33".repeat(20)}`)
const slot = fc.constantFrom(`0x${"00".repeat(32)}`, `0x${"00".repeat(31)}01`, `0x${"ff".repeat(32)}`)
const word = fc.oneof(fc.constantFrom(0n, 1n, (1n << 256n) - 1n), fc.bigInt({ min: 0n, max: (1n << 256n) - 1n }))
const nonce = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
const code = fc.uint8Array({ maxLength: 8 })

const setAccount = fc.record({ kind: fc.constant("setAccount" as const), address, nonce, balance: word, code })
const setStorage = fc.record({ kind: fc.constant("setStorage" as const), address, slot, value: word })
const command: fc.Arbitrary<Command> = fc.oneof(
	{ weight: 4, arbitrary: setAccount },
	{ weight: 6, arbitrary: setStorage },
	{ weight: 3, arbitrary: fc.record({ kind: fc.constant("import" as const), address, slot, value: word }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("deleteAccount" as const), address }) },
	{ weight: 3, arbitrary: fc.constant({ kind: "snapshot" as const }) },
	{ weight: 2, arbitrary: fc.record({ kind: fc.constant("restore" as const), pick: fc.nat(7) }) },
	{ weight: 1, arbitrary: fc.record({ kind: fc.constant("commit" as const), pick: fc.nat(7) }) },
)

const cloneModel = (model: Model): Model =>
	new Map([...model].map(([key, account]) => [key, { ...account, storage: new Map(account.storage) }]))

const dumpModel = (model: Model): WorldStateDump =>
	Object.fromEntries(
		[...model].map(([key, account]) => [
			key,
			{
				nonce: `0x${account.nonce.toString(16)}`,
				balance: `0x${account.balance.toString(16)}`,
				code: `0x${Buffer.from(account.code).toString("hex")}`,
				storage: Object.fromEntries([...account.storage].map(([key, value]) => [key, `0x${value.toString(16)}`])),
			},
		]),
	)

const withState = <A>(use: (state: WorldStateApi) => Effect.Effect<A, unknown>): Promise<A> =>
	Effect.runPromise(Effect.flatMap(WorldStateService, use).pipe(Effect.provide(WorldStateTest)))

const run = (state: WorldStateApi, commands: readonly Command[]) =>
	Effect.gen(function* () {
		let model: Model = new Map()
		let live: { readonly id: number; readonly copy: Model }[] = []

		for (const step of commands) {
			switch (step.kind) {
				case "setAccount": {
					const { address, nonce, balance, code } = step
					yield* state.setAccount(address, { nonce, balance, code, codeHash: EMPTY_CODE_HASH })
					model.set(address, { nonce, balance, code, storage: model.get(address)?.storage ?? new Map() })
					break
				}
				case "setStorage": {
					const account = model.get(step.address)
					const result = yield* Effect.either(state.setStorage(step.address, step.slot, step.value))
					expect(result._tag).toBe(account === undefined ? "Left" : "Right")
					account?.storage.set(step.slot, step.value)
					break
				}
				case "import": {
					const { address, slot, value } = step
					const hex = `0x${value.toString(16)}`
					yield* state.loadState({ [address]: { balance: hex, nonce: "0x1", code: "0x60", storage: { [slot]: hex } } })
					const storage = new Map(model.get(address)?.storage)
					storage.set(slot, value)
					model.set(address, { balance: value, nonce: 1n, code: Uint8Array.of(0x60), storage })
					break
				}
				case "deleteAccount": {
					yield* state.deleteAccount(step.address)
					model.delete(step.address)
					break
				}
				case "snapshot":
					live.push({ id: yield* state.snapshot(), copy: cloneModel(model) })
					break
				case "restore": {
					const index = step.pick % Math.max(live.length, 1)
					const target = live[index]
					if (target === undefined) break
					yield* state.restore(target.id)
					model = cloneModel(target.copy)
					live = live.slice(0, index)
					break
				}
				case "commit": {
					const index = step.pick % Math.max(live.length, 1)
					const target = live[index]
					if (target === undefined) break
					yield* state.commit(target.id)
					live = live.filter((_, i) => i !== index)
					break
				}
			}
			expect(yield* state.dumpState()).toEqual(dumpModel(model))
		}

		// Unwind what is left, innermost first: every surviving snapshot must still be exact.
		for (const { id, copy } of live.reverse()) {
			yield* state.restore(id)
			expect(yield* state.dumpState()).toEqual(dumpModel(copy))
		}
	})

const A = `0x${"11".repeat(20)}`
const S = `0x${"00".repeat(32)}`
const account = (balance: bigint): Command => ({
	kind: "setAccount",
	address: A,
	nonce: 0n,
	balance,
	code: new Uint8Array(0),
})
const store = (value: bigint): Command => ({ kind: "setStorage", address: A, slot: S, value })
const snapshot: Command = { kind: "snapshot" }

describe("WorldState properties", () => {
	it("nested snapshot, restore and commit match a full-copy model", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(command, { maxLength: 40 }), (commands) => withState((state) => run(state, commands))),
			{
				...budget(300),
				examples: [
					// Two writes to one key must unwind newest first.
					[[account(1n), snapshot, account(2n), account(3n), { kind: "restore", pick: 0 }]],
					// A slot first written after the snapshot must vanish, not become an explicit zero.
					[[account(1n), snapshot, store(7n), { kind: "restore", pick: 0 }]],
					// Reusing the same address twice must restore each snapshot's own slots.
					[
						[
							account(1n),
							store(1n),
							snapshot,
							{ kind: "deleteAccount", address: A },
							account(2n),
							store(2n),
							snapshot,
							{ kind: "deleteAccount", address: A },
							account(3n),
							store(3n),
						],
					],
					// Committing the outer snapshot must leave the inner one restorable.
					[[account(1n), snapshot, store(1n), snapshot, store(2n), { kind: "commit", pick: 0 }]],
				],
			},
		)
	})

	it("dump and load reproduce the same state in a fresh world", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(fc.oneof(setAccount, setStorage), { maxLength: 30 }), async (commands) => {
				const dump = await withState((state) => Effect.zipRight(run(state, commands), state.dumpState()))
				const wire = JSON.parse(JSON.stringify(dump)) as WorldStateDump
				const reloaded = await withState((state) => Effect.zipRight(state.loadState(wire), state.dumpState()))
				expect(reloaded).toEqual(dump)
			}),
			budget(150),
		)
	})

	it("restore recovers the storage of an account deleted after the snapshot", async () => {
		const value = await withState((state) =>
			Effect.gen(function* () {
				yield* state.setAccount(A, { nonce: 0n, balance: 0n, code: new Uint8Array(0), codeHash: EMPTY_CODE_HASH })
				yield* state.setStorage(A, S, 1n)
				yield* state.setStorage(A, "0x02", 2n)
				const id = yield* state.snapshot()
				yield* state.deleteAccount(A)
				expect(yield* state.getStorage(A, S)).toBe(0n)
				yield* state.setAccount(A, { nonce: 1n, balance: 9n, code: new Uint8Array(0), codeHash: EMPTY_CODE_HASH })
				yield* state.setStorage(A, S, 7n)
				yield* state.restore(id)
				expect(yield* state.getStorage(A, "0x02")).toBe(2n)
				return yield* state.getStorage(A, S)
			}),
		)
		expect(value).toBe(1n)
	})
})

const B = `0x${"11".repeat(19)}12`
const funded = (value: bigint): readonly Command[] => [account(value), store(value)]
const drop: Command = { kind: "deleteAccount", address: A }
const storeNew: Command = { kind: "setStorage", address: A, slot: `0x${"00".repeat(31)}01`, value: 8n }
const storeB = (value: bigint): Command => ({ kind: "setStorage", address: B, slot: S, value })
const neighbor: readonly Command[] = [
	{ kind: "setAccount", address: B, nonce: 1n, balance: 2n, code: new Uint8Array(0) },
	storeB(2n),
]
const dropB: Command = { kind: "deleteAccount", address: B }
// `pick` indexes the snapshots still live at that step, outermost first.
const restore = (pick: number): Command => ({ kind: "restore", pick })
const commit = (pick: number): Command => ({ kind: "commit", pick })

const recreationCases: readonly (readonly [name: string, commands: readonly Command[]])[] = [
	[
		"removes a zero slot created by a replacement account",
		[account(1n), snapshot, drop, account(2n), store(0n), restore(0)],
	],
	[
		"retains an explicitly stored zero across replacement",
		[account(1n), store(0n), snapshot, drop, account(2n), restore(0)],
	],
	[
		"undoes a zeroed reused slot and a slot only the new account wrote",
		[...funded(7n), snapshot, drop, account(2n), store(0n), storeNew, restore(0)],
	],
	[
		"ignores a repeated delete and a rejected write in between",
		[...funded(5n), snapshot, drop, store(6n), drop, account(2n), restore(0)],
	],
	[
		"restores the second generation, accepts a write, then restores the first",
		[...funded(1n), snapshot, drop, ...funded(2n), snapshot, drop, ...funded(3n), restore(1), store(4n), restore(0)],
	],
	[
		"undoes two deletes from the outer snapshot after the inner one commits",
		[...funded(1n), snapshot, drop, ...funded(2n), snapshot, drop, account(3n), store(0n), commit(1), restore(0)],
	],
	[
		"keeps the account deleted when the outer snapshot commits and the inner one restores",
		[...funded(1n), snapshot, drop, snapshot, ...funded(2n), commit(0), restore(0), account(3n)],
	],
	[
		"restores both remaining levels after the middle snapshot commits",
		[...funded(1n), snapshot, drop, snapshot, ...funded(2n), snapshot, drop, commit(1), restore(1), restore(0)],
	],
	[
		"isolates the same slot in neighboring accounts deleted at different levels",
		[...funded(1n), ...neighbor, snapshot, drop, storeB(0n), snapshot, dropB, ...funded(3n), restore(1), restore(0)],
	],
	[
		"restores writes made to a revived account when it is deleted again",
		[...funded(1n), snapshot, drop, account(2n), restore(0), store(5n), snapshot, drop, ...funded(3n), restore(0)],
	],
]

describe("WorldState account deletion and re-creation across snapshots", () => {
	for (const [name, commands] of recreationCases) {
		it(name, () => withState((state) => run(state, commands)))
	}
})
