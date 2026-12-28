import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { bigintToBytes32 } from "./conversions.js"
import { WasmExecutionError } from "./errors.js"
import { type BlockContext, EvmWasmService, EvmWasmTest, type ExecuteParams, type HostCallbacks } from "./wasm.js"

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"))
const word = (n: bigint) => n.toString(16).padStart(64, "0")
const push = (n: bigint) => `7f${word(n)}`
const RETURN_TOP = "5f5260205ff3" // MSTORE top at 0, RETURN 32 bytes
const MAX = (1n << 256n) - 1n

// Every value differs, so reading the wrong field fails.
const block: BlockContext = {
	number: 1000n,
	timestamp: 1_800_000_001n,
	gasLimit: 30_000_002n,
	baseFee: 1_000_000_003n,
	coinbase: bytes("00c0ffee00000000000000000000000000000004"),
	chainId: 31_337n,
}
const gasPrice = 2_000_000_005n

/** Runs the plain and traced paths, checks that they agree, and returns the traced result. */
const run = (params: ExecuteParams, callbacks: HostCallbacks = {}) =>
	Effect.gen(function* () {
		const evm = yield* EvmWasmService
		const plain = yield* evm.executeAsync(params, callbacks)
		const { structLogs, ...traced } = yield* evm.executeWithTrace(params, callbacks)
		expect(traced).toEqual(plain)
		expect(structLogs.reduce((sum, step) => sum + step.gasCost, 0n)).toBe(plain.gasUsed)
		return { ...plain, structLogs }
	}).pipe(Effect.provide(EvmWasmTest))

const top = (code: string, extra: Partial<ExecuteParams> = { block, gasPrice }, callbacks?: HostCallbacks) =>
	run({ bytecode: bytes(code + RETURN_TOP), ...extra }, callbacks).pipe(
		Effect.map((result) => BigInt(`0x${Buffer.from(result.output).toString("hex")}`)),
	)

describe("block and fee opcodes", () => {
	for (const [op, name, expected, unset] of [
		["3a", "GASPRICE", gasPrice, 0n],
		["41", "COINBASE", 0xc0ffee00000000000000000000000000000004n, 0n],
		["42", "TIMESTAMP", block.timestamp, 0n],
		["43", "NUMBER", block.number, 0n],
		["44", "PREVRANDAO", 0n, 0n],
		["45", "GASLIMIT", block.gasLimit, 0n],
		["46", "CHAINID", block.chainId, 0n],
		["48", "BASEFEE", block.baseFee, 0n],
		["4a", "BLOBBASEFEE", 1n, 1n],
	] as const) {
		it.effect(`${name} pushes its value for two gas`, () =>
			Effect.gen(function* () {
				expect(yield* top(op)).toBe(expected)
				expect(yield* top(op, {})).toBe(unset)

				const exact = yield* run({ bytecode: bytes(op), block, gasPrice, gas: 2n })
				expect(exact.structLogs).toMatchObject([{ op: name, gasCost: 2n }])
				const error = yield* Effect.flip(run({ bytecode: bytes(op), block, gasPrice, gas: 1n }))
				expect(error.message).toBe("Out of gas")
				const full = yield* Effect.flip(run({ bytecode: bytes("5f".repeat(1024) + op), block }))
				expect(full.message).toBe(`${name}: stack overflow`)
			}),
		)
	}

	it.effect("keeps values that exceed a word inside 256 bits", () =>
		Effect.gen(function* () {
			expect(yield* top("42", { block: { ...block, timestamp: MAX + 8n } })).toBe(7n)
		}),
	)

	it.effect("BLOBHASH replaces any index with zero for three gas", () =>
		Effect.gen(function* () {
			for (const index of [0n, 1n, MAX]) expect(yield* top(`${push(index)}49`)).toBe(0n)
			expect((yield* run({ bytecode: bytes("5f49") })).structLogs[1]).toMatchObject({ op: "BLOBHASH", gasCost: 3n })
			expect((yield* Effect.flip(run({ bytecode: bytes("49") }))).message).toBe("BLOBHASH: stack underflow")
		}),
	)
})

describe("BLOCKHASH", () => {
	const hashOf = (number: bigint) => 0xabc000n + number
	const recording = () => {
		const requests: bigint[] = []
		const callbacks: HostCallbacks = {
			onBlockHash: (number) =>
				Effect.sync(() => {
					requests.push(number)
					return bigintToBytes32(hashOf(number))
				}),
		}
		return { requests, callbacks }
	}

	it.effect("reads only the 256 blocks before the current one", () =>
		Effect.gen(function* () {
			const { requests, callbacks } = recording()
			for (const [number, expected] of [
				[999n, hashOf(999n)],
				[744n, hashOf(744n)],
				[743n, 0n],
				[1000n, 0n],
				[1001n, 0n],
				[MAX, 0n],
			] as const) {
				expect(yield* top(`${push(number)}40`, { block }, callbacks)).toBe(expected)
			}
			expect([...new Set(requests)]).toEqual([999n, 744n])
		}),
	)

	it.effect("reaches block zero early in the chain", () =>
		Effect.gen(function* () {
			const { callbacks } = recording()
			expect(yield* top("5f40", { block: { ...block, number: 256n } }, callbacks)).toBe(hashOf(0n))
			expect(yield* top("5f40", { block: { ...block, number: 257n } }, callbacks)).toBe(0n)
			expect(yield* top("5f40", { block: { ...block, number: 0n } }, callbacks)).toBe(0n)
		}),
	)

	it.effect("costs 20 gas, needs an operand and reads zero without a callback", () =>
		Effect.gen(function* () {
			const result = yield* run({ bytecode: bytes("5f40"), block, gas: 22n })
			expect(result.structLogs[1]).toMatchObject({ op: "BLOCKHASH", gasCost: 20n })
			expect(yield* top(`${push(999n)}40`, { block })).toBe(0n)
			expect((yield* Effect.flip(run({ bytecode: bytes("40"), block }))).message).toBe("BLOCKHASH: stack underflow")
		}),
	)

	it.effect("stops execution when the host cannot supply a hash", () =>
		Effect.gen(function* () {
			const missing: HostCallbacks = {
				onBlockHash: () => Effect.fail(new WasmExecutionError({ message: "not stored locally" })),
			}
			const error = yield* Effect.flip(top(`${push(999n)}40`, { block }, missing))
			expect(error.message).toBe("not stored locally")
		}),
	)
})
