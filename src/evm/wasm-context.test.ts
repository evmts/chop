import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { WasmExecutionError } from "./errors.js"
import { EvmWasmService, EvmWasmTest, type ExecuteParams } from "./wasm.js"

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"))
const toHex = (data: Uint8Array) => Buffer.from(data).toString("hex")
const word = (hex: string) => hex.padStart(64, "0")

const CALLER = "000102030405060708090a0b0c0d0e0f10111213" // leading zero byte
const CONTRACT = "fffefdfcfbfaf9f8f7f6f5f4f3f2f1f0efeeedec" // high bit set
const caller = bytes(CALLER)
const address = bytes(CONTRACT)
const RETURN_TOP = "60005260206000f3" // MSTORE top at 0, RETURN 32 bytes
const OPS = ["30", "32", "33"]

/** Runs both paths, checks that they agree, and returns the traced result. */
const runBoth = (params: ExecuteParams) =>
	Effect.gen(function* () {
		const evm = yield* EvmWasmService
		const plain = yield* evm.execute(params)
		const traced = yield* evm.executeWithTrace(params, {})
		const { structLogs, ...result } = traced
		expect(result).toEqual(plain)
		expect(structLogs.reduce((sum, step) => sum + step.gasCost, 0n)).toBe(plain.gasUsed)
		return traced
	})

const expectBothFail = (params: ExecuteParams, message: string) =>
	Effect.gen(function* () {
		const evm = yield* EvmWasmService
		for (const run of [evm.execute(params), evm.executeWithTrace(params, {})]) {
			const error = yield* Effect.flip(run)
			expect(error).toBeInstanceOf(WasmExecutionError)
			expect(error.message).toContain(message)
		}
	})

describe("EvmWasmTest context opcodes", () => {
	// Default cases set the other address, so reading the wrong field fails
	for (const [name, code, context, expected] of [
		["ADDRESS left-pads the contract address", "30", { address }, CONTRACT],
		["ORIGIN left-pads the top-level caller", "32", { caller }, CALLER],
		["CALLER left-pads the caller", "33", { caller }, CALLER],
		["ADDRESS defaults to zero", "30", { caller }, ""],
		["ORIGIN defaults to zero", "32", { address }, ""],
		["CALLER defaults to zero", "33", { address }, ""],
	] as const) {
		it.effect(name, () =>
			Effect.gen(function* () {
				const result = yield* runBoth({ bytecode: bytes(code + RETURN_TOP), ...context })
				expect(result.success).toBe(true)
				expect(toHex(result.output)).toBe(word(expected))
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}

	it.effect("returns distinct contract and caller words from one frame", () =>
		Effect.gen(function* () {
			const bytecode = bytes("305f52326020523360405260605ff3")
			const result = yield* runBoth({ bytecode, caller, address })
			expect(toHex(result.output)).toBe(word(CONTRACT) + word(CALLER) + word(CALLER))
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("traces names, program counters, gas and stack", () =>
		Effect.gen(function* () {
			const result = yield* runBoth({ bytecode: bytes(OPS.join("")), caller, address, gas: 100n })
			expect(result.gasUsed).toBe(6n)
			expect(result.structLogs).toMatchObject([
				{ pc: 0, op: "ADDRESS", gas: 100n, gasCost: 2n, depth: 1, stack: [] },
				{ pc: 1, op: "ORIGIN", gas: 98n, gasCost: 2n, depth: 1, stack: [word(CONTRACT)] },
				{ pc: 2, op: "CALLER", gas: 96n, gasCost: 2n, depth: 1, stack: [word(CONTRACT), word(CALLER)] },
			])
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("accepts exactly 2 gas per opcode and rejects 1", () =>
		Effect.gen(function* () {
			for (const op of OPS) {
				expect((yield* runBoth({ bytecode: bytes(op), gas: 2n })).gasUsed).toBe(2n)
				yield* expectBothFail({ bytecode: bytes(op), gas: 1n }, "Out of gas")
			}
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("fills the stack to 1024 words and rejects one more", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			for (const op of OPS) {
				const full = "5f".repeat(1023) + op
				expect((yield* evm.execute({ bytecode: bytes(full) })).success).toBe(true)
				const error = yield* Effect.flip(evm.execute({ bytecode: bytes(full + op) }))
				expect(error.message).toContain("stack overflow")
			}
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})

it.effect("rejects malformed context addresses instead of widening a stack word", () =>
	Effect.gen(function* () {
		for (const n of [0, 19, 21, 33]) {
			const invalid = new Uint8Array(n)
			for (const op of OPS) {
				yield* expectBothFail({ bytecode: bytes(op), address: invalid, caller: invalid }, "20-byte address")
			}
		}
	}).pipe(Effect.provide(EvmWasmTest)),
)
