import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { bytesToBigint, hexToBytes } from "./conversions.js"
import { EvmWasmService, EvmWasmTest, type ExecuteParams } from "./wasm.js"

const MAX = 2n ** 256n - 1n
const MIN_SIGNED = 2n ** 255n
const neg = (n: bigint) => BigInt.asUintN(256, -n)

const push = (n: bigint) => `7f${n.toString(16).padStart(64, "0")}`
/** Bytecode that pushes the operands so that the first ends up on top, then runs the opcode. */
const op = (opcode: string, ...operands: bigint[]) => `${operands.reverse().map(push).join("")}${opcode}`
/** PUSH0 MSTORE PUSH1 0x20 PUSH0 RETURN */
const RETURN_TOP = "5f5260205ff3"

type Context = Omit<ExecuteParams, "bytecode">

/** Run through both interpreters, which must agree on the result and on gas. */
const run = (code: string, context: Context = {}) =>
	Effect.gen(function* () {
		const evm = yield* EvmWasmService
		const params = { bytecode: hexToBytes(code), ...context }
		const plain = yield* evm.execute(params)
		const { structLogs, ...traced } = yield* evm.executeWithTrace(params, {})
		expect(traced).toEqual(plain)
		expect(structLogs.reduce((sum, log) => sum + log.gasCost, 0n)).toBe(plain.gasUsed)
		expect(structLogs.every((log) => !log.op.startsWith("UNKNOWN"))).toBe(true)
		return { ...plain, structLogs }
	})
const top = (code: string, context?: Context) =>
	run(`${code}${RETURN_TOP}`, context).pipe(Effect.map(({ output }) => bytesToBigint(output)))
const failure = (code: string, context: Context = {}) =>
	Effect.gen(function* () {
		const evm = yield* EvmWasmService
		const params = { bytecode: hexToBytes(code), ...context }
		const { message } = yield* evm.execute(params).pipe(Effect.flip)
		expect((yield* evm.executeWithTrace(params, {}).pipe(Effect.flip)).message).toBe(message)
		return message
	})

const VECTORS: readonly (readonly [label: string, code: string, expected: bigint])[] = [
	["MUL wraps", op("02", MAX, 2n), MAX - 1n],
	["SUB wraps", op("03", 0n, 1n), MAX],
	["DIV by zero is zero", op("04", 7n, 0n), 0n],
	["DIV is unsigned", op("04", MAX, 2n), MIN_SIGNED - 1n],
	["SDIV truncates toward zero", op("05", neg(7n), 2n), neg(3n)],
	["SDIV of the minimum by -1 overflows to itself", op("05", MIN_SIGNED, MAX), MIN_SIGNED],
	["SDIV by zero is zero", op("05", 7n, 0n), 0n],
	["MOD by zero is zero", op("06", 7n, 0n), 0n],
	["MOD", op("06", 17n, 5n), 2n],
	["SMOD takes the sign of the dividend", op("07", neg(8n), 3n), neg(2n)],
	["SMOD ignores the sign of the divisor", op("07", 8n, neg(3n)), 2n],
	["ADDMOD does not wrap before the modulus", op("08", MAX, 2n, 2n), 1n],
	["MULMOD does not wrap before the modulus", op("09", MAX, MAX, 12n), 9n],
	["MULMOD by zero is zero", op("09", 3n, 4n, 0n), 0n],
	["EXP", op("0a", 3n, 5n), 243n],
	["EXP wraps", op("0a", 2n, 256n), 0n],
	["EXP of zero to zero is one", op("0a", 0n, 0n), 1n],
	["SIGNEXTEND extends a negative byte", op("0b", 0n, 0x12ffn), MAX],
	["SIGNEXTEND truncates a positive byte", op("0b", 0n, 0x127fn), 0x7fn],
	["SIGNEXTEND from byte 31 keeps the word", op("0b", 31n, MAX), MAX],
	["LT is unsigned", op("10", MAX, 1n), 0n],
	["GT is unsigned", op("11", MAX, 1n), 1n],
	["SLT is signed", op("12", MAX, 1n), 1n],
	["SGT is signed", op("13", MAX, 1n), 0n],
	["EQ", op("14", 5n, 5n), 1n],
	["ISZERO", op("15", 0n), 1n],
	["AND", op("16", 0b1100n, 0b1010n), 0b1000n],
	["OR", op("17", 0b1100n, 0b1010n), 0b1110n],
	["XOR", op("18", 0b1100n, 0b1010n), 0b0110n],
	["NOT", op("19", 0n), MAX],
	["BYTE counts from the most significant byte", op("1a", 30n, 0xabcdn), 0xabn],
	["BYTE past the word is zero", op("1a", 32n, MAX), 0n],
	["SHL", op("1b", 255n, 3n), MIN_SIGNED],
	["SHL by 256 is zero", op("1b", 256n, 1n), 0n],
	["SHR", op("1c", 255n, MAX), 1n],
	["SHR by 256 is zero", op("1c", 256n, MAX), 0n],
	["SAR keeps the sign", op("1d", 4n, neg(16n)), MAX],
	["SAR by 256 of a negative is -1", op("1d", 256n, MIN_SIGNED), MAX],
	["SAR by 256 of a positive is zero", op("1d", 256n, 1n), 0n],
	[
		"KECCAK256 of no data ignores the offset",
		op("20", MAX, 0n),
		0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470n,
	],
	["PC", "5f5058", 2n],
	["CODESIZE", "38", 7n],
	["PUSH2", "61abcd", 0xabcdn],
	["PUSH32", push(MAX - 5n), MAX - 5n],
	["DUP1", "600a80", 10n],
	["SWAP1", "600a600b90", 10n],
	// Stack 1..16, 17
	["DUP16", `${Array.from({ length: 16 }, (_, i) => push(BigInt(i + 1))).join("")}8f`, 1n],
	["SWAP16", `${Array.from({ length: 17 }, (_, i) => push(BigInt(i + 1))).join("")}9f`, 1n],
	["POP", "600a600b50", 10n],
	// JUMP over INVALID
	["JUMP", "600a600656fe5b", 10n],
	// MSTORE(0, 0x0102), MCOPY(1, 0, 32), MLOAD(1)
	["MCOPY handles overlap", `${op("52", 0n, 0x0102n)}60205f60015e600151`, 0x0102n],
	["MSTORE8 stores the low byte", `${op("53", 31n, 0xabcdn)}5f51`, 0xcdn],
	["MSIZE counts whole words", `${op("53", 0x2000n, 1n)}59`, 0x2020n],
]

describe("frame opcodes", () => {
	for (const [label, code, expected] of VECTORS) {
		it.effect(label, () =>
			Effect.gen(function* () {
				expect(yield* top(code)).toBe(expected)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}

	it.effect("reads the call context and zero-pads calldata", () =>
		Effect.gen(function* () {
			const context = {
				address: new Uint8Array(20).fill(0xaa),
				caller: new Uint8Array(20).fill(0xbb),
				value: Uint8Array.of(7),
				calldata: Uint8Array.of(1, 2),
			}
			expect(yield* top("30", context)).toBe(bytesToBigint(context.address))
			expect(yield* top("33", context)).toBe(bytesToBigint(context.caller))
			expect(yield* top("34", context)).toBe(7n)
			// CALLDATALOAD(1), CALLDATALOAD(2**256 - 1)
			expect(yield* top("600135", context)).toBe(2n << 248n)
			expect(yield* top(op("35", MAX), context)).toBe(0n)
			// MSTORE(0, MAX), CALLDATACOPY(0, 1, 31), MLOAD(0)
			expect(yield* top(`${op("52", 0n, MAX)}601f60015f375f51`, context)).toBe((2n << 248n) | 0xffn)
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("charges operand-dependent gas and quadratic memory growth", () =>
		Effect.gen(function* () {
			// PUSH1 1, PUSH1 1, EXP with a one-byte exponent; then PUSH2 0x0100 for a two-byte one
			expect((yield* run("600160010a")).gasUsed).toBe(6n + 10n + 50n)
			expect((yield* run("61010060010a")).gasUsed).toBe(6n + 10n + 100n)
			// KECCAK256(0, 33): two words hashed, two words of memory
			expect((yield* run("60215f20")).gasUsed).toBe(5n + 30n + 12n + 6n)
			// MSTORE8(0x7fff, 0) grows memory to 1024 words: 3 * 1024 + 1024^2 / 512
			expect((yield* run("5f617fff53")).gasUsed).toBe(5n + 3n + 5120n)
			// GAS reports what is left after its own cost
			expect(yield* top("5a", { gas: 1000n })).toBe(998n)
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("zero-pads PUSH data cut off by the end of the code", () =>
		Effect.gen(function* () {
			// PUSH1 3, JUMP lands on JUMPDEST, then a PUSH32 with one byte of data
			const { success, structLogs } = yield* run("6003565b7f01")
			expect(success).toBe(true)
			expect(structLogs.map((log) => log.op)).toEqual(["PUSH1", "JUMP", "JUMPDEST", "PUSH32"])
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("halts on bad jumps, stack bounds and unaffordable memory", () =>
		Effect.gen(function* () {
			for (const [code, message] of [
				["56", "JUMP: stack underflow"],
				// Destination 1 is PUSH1 data that equals JUMPDEST
				["605b600156", "JUMP: invalid jump destination"],
				[op("56", MAX), "JUMP: invalid jump destination"],
				["600102", "MUL: stack underflow"],
				["6001600108", "ADDMOD: stack underflow"],
				["6000600039", "CODECOPY: stack underflow"],
				["600181", "DUP2: stack underflow"],
				["600190", "SWAP1: stack underflow"],
				[op("52", MAX, 0n), "Out of gas"],
				[op("37", 0n, 0n, MAX), "Out of gas"],
				// TIMESTAMP needs block context
				["42", "Unsupported opcode: 0x42"],
			] as const) {
				expect(yield* failure(code)).toBe(message)
			}
			// JUMPDEST PUSH0 PUSH0 JUMP leaves one more word on the stack each iteration
			const evm = yield* EvmWasmService
			expect((yield* evm.execute({ bytecode: hexToBytes("5b5f5f56") }).pipe(Effect.flip)).message).toBe(
				"Stack overflow",
			)
			// 64 MiB cap, whatever the gas limit
			expect(yield* failure(op("52", 2n ** 26n, 0n), { gas: 2n ** 64n })).toBe("Out of gas")
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})
