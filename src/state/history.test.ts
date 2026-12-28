import { Effect, type Layer } from "effect"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { ForkWorldStateTest } from "../node/fork/fork-state.js"
import { EMPTY_CODE_HASH } from "./account.js"
import { type WorldStateReader, WorldStateService, WorldStateTest } from "./world-state.js"

// The oracle reads every account and slot at each mark. Reading the mark later must return the same.
// Replay a failure: FC_SEED=<seed> FC_PATH=<path> bunx vitest run src/state/history.test.ts
const { FC_SEED, FC_PATH } = process.env
const budget = {
	numRuns: 300,
	seed: FC_SEED === undefined ? 20261228 : Number(FC_SEED),
	...(FC_PATH === undefined ? {} : { path: FC_PATH }),
}

const addresses = ["11", "22", "33"].map((byte) => `0x${byte.repeat(20)}`)
const slots = ["00", "01", "ff"].map((byte) => `0x${byte.padStart(64, "0")}`)
const address = fc.constantFrom(...addresses)
const slot = fc.constantFrom(...slots)
const value = fc.bigInt({ min: 0n, max: 9n })

const kind = <K extends string>(name: K) => fc.constant(name)
const change = [
	{ weight: 4, arbitrary: fc.record({ kind: kind("account"), address, value }) },
	{ weight: 6, arbitrary: fc.record({ kind: kind("slot"), address, slot, value }) },
	{ weight: 2, arbitrary: fc.record({ kind: kind("import"), address, slot, value }) },
	// An import without storage keeps the slot map in use.
	{ weight: 1, arbitrary: fc.record({ kind: kind("importAccount"), address, value }) },
	{ weight: 4, arbitrary: fc.record({ kind: kind("mark") }) },
	{ weight: 1, arbitrary: fc.record({ kind: kind("snapshot") }) },
	{ weight: 1, arbitrary: fc.record({ kind: kind("restore") }) },
] as const
const deletion = { weight: 2, arbitrary: fc.record({ kind: kind("delete"), address }) }

const readAll = (state: WorldStateReader) =>
	Effect.forEach(addresses, (address) =>
		Effect.gen(function* () {
			const { nonce, balance, code } = yield* state.getAccount(address)
			return {
				nonce,
				balance,
				code: [...code],
				slots: yield* Effect.forEach(slots, (s) => state.getStorage(address, s)),
			}
		}),
	)

type Command = { kind: string; address?: string; slot?: string; value?: bigint }

const check = (commands: readonly Command[], layer: Layer.Layer<WorldStateService>) =>
	Effect.gen(function* () {
		const state = yield* WorldStateService
		type Mark = { mark: number; seen: unknown }
		let marks: Mark[] = []
		const snapshots: { id: number; marks: Mark[] }[] = []
		for (const { kind, address = "", slot = "", value = 0n } of commands) {
			const account = {
				nonce: value,
				balance: value * 2n,
				code: new Uint8Array([Number(value)]),
				codeHash: EMPTY_CODE_HASH,
			}
			if (kind === "account") yield* state.setAccount(address, account)
			else if (kind === "slot") yield* Effect.ignore(state.setStorage(address, slot, value))
			else if (kind === "delete") yield* state.deleteAccount(address)
			else if (kind === "mark") marks = [...marks, { mark: yield* state.mark(), seen: yield* readAll(state) }]
			else if (kind === "snapshot") snapshots.push({ id: yield* state.snapshot(), marks })
			else if (kind === "restore") {
				const last = snapshots.pop()
				if (!last) continue
				yield* state.restore(last.id)
				marks = last.marks
			} else {
				const storage: Record<string, string> = kind === "import" ? { [slot]: `0x${value.toString(16)}` } : {}
				yield* state.loadState({ [address]: { nonce: "0x7", balance: "0x7", code: "0x07", storage } })
			}
			for (const { mark, seen } of marks) expect(yield* readAll(yield* state.at(mark))).toEqual(seen)
		}
	}).pipe(Effect.provide(layer), Effect.runPromise)

describe("state history", () => {
	it("reads every mark of a local world as it was", () =>
		fc.assert(
			fc.asyncProperty(fc.array(fc.oneof(...change, deletion), { maxLength: 30 }), (commands) =>
				check(commands, WorldStateTest),
			),
			budget,
		))

	// A deletion on a fork does not journal the slots it removes, so this one leaves deletions out.
	it("reads every mark of a fork as it was, including values from upstream", () => {
		const upstream = {
			eth_getBalance: "0x64",
			eth_getTransactionCount: "0x5",
			eth_getCode: "0x6001",
			eth_getStorageAt: "0x9",
		}
		return fc.assert(
			fc.asyncProperty(fc.array(fc.oneof(...change), { maxLength: 30 }), (commands) =>
				check(commands, ForkWorldStateTest({ blockNumber: 1n }, upstream)),
			),
			budget,
		)
	})
})
