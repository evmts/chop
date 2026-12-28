import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { WasmExecutionError } from "./errors.js"
import { EvmWasmService, EvmWasmTest } from "./wasm.js"

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"))
const toHex = (data: Uint8Array) => Buffer.from(data).toString("hex")
const word = (hex: string) => hex.padStart(64, "0")

const MAX = "ff".repeat(32) // -1 when signed
const MIN = `80${"00".repeat(31)}` // most negative int256
const MAX_SIGNED = `7f${"ff".repeat(31)}`
const SEQ = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
const RETURN_TOP = "60005260206000f3" // MSTORE top at 0, RETURN 32 bytes
const PUSH_16 = "600160026003600460056006600760086009600a600b600c600d600e600f6010"
const DEPTHS = ["10", "0f", "0e", "0d", "0c", "0b", "0a", "09", "08", "07", "06", "05", "04", "03", "02", "01"]

interface Case {
	op: string
	code: string
	result: string
	gas: number
	note?: string
	calldata?: string
	value?: string
}

const opcode = (base: number, n: number) => (base + n).toString(16)

const stackCases: Case[] = [
	{ op: "PUSH0", code: "5f", result: "00", gas: 2 },
	...Array.from({ length: 32 }, (_, i) => {
		const data = SEQ.slice(0, (i + 1) * 2)
		return { op: `PUSH${i + 1}`, code: opcode(0x60, i) + data, result: data, gas: 3 }
	}),
	...DEPTHS.map((result, i) => ({ op: `DUP${i + 1}`, code: PUSH_16 + opcode(0x80, i), result, gas: 3 })),
	...DEPTHS.flatMap((result, i) => {
		const op = `SWAP${i + 1}`
		const code = `${PUSH_16}6011${opcode(0x90, i)}`
		return [
			{ op, code, result, gas: 3, note: "new top" },
			{ op, code: code + "50".repeat(i + 1), result: "11", gas: 3, note: "old top moved down" },
		]
	}),
	{ op: "POP", code: "602a60ff50", result: "2a", gas: 2 },
]

const cases: Case[] = [
	{
		op: "KECCAK256",
		code: `5f7f${MAX}20`,
		result: "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
		gas: 30,
		note: "ignores a maximal offset for empty input",
	},
	{
		op: "KECCAK256",
		code: "626162635f526003601d20",
		result: "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
		gas: 36,
		note: "hashes only abc at the end of an allocated word",
	},
	{
		op: "KECCAK256",
		code: "60215f20",
		result: "f39a869f62e75cf5f0bf914688a6b289caf2049435d8e68c5c5e6d05e44913f3",
		gas: 48,
		note: "reads 33 zero bytes from fresh memory",
	},
	{ op: "EXP", code: "5f5f0a", result: "01", gas: 10, note: "zero to zero" },
	{ op: "EXP", code: "60015f0a", result: "00", gas: 60, note: "zero base" },
	{ op: "EXP", code: "600260030a", result: "09", gas: 60, note: "base on top" },
	{ op: "EXP", code: "600360020a", result: "08", gas: 60, note: "reverse operands" },
	{ op: "EXP", code: "60ff60020a", result: MIN, gas: 60, note: "highest bit" },
	{ op: "EXP", code: "61010060020a", result: "00", gas: 110, note: "wraps to zero" },
	{ op: "EXP", code: "62000002600a0a", result: "64", gas: 60, note: "ignores leading zero bytes" },
	{ op: "EXP", code: `60027f${MAX}0a`, result: "01", gas: 60, note: "wrapped square" },
	{ op: "EXP", code: `7f${MAX}5f190a`, result: MAX, gas: 1610, note: "largest exponent" },
	{ op: "EXP", code: `7f${MIN}5f190a`, result: "01", gas: 1610, note: "large even exponent" },
	{ op: "PC", code: "58", result: "00", gas: 2, note: "first byte" },
	{ op: "PC", code: `7f${MAX}5058`, result: "22", gas: 2, note: "skips PUSH32 data" },
	{ op: "PC", code: "600456fe5b58", result: "05", gas: 2, note: "after a taken jump" },
	{ op: "MSIZE", code: "59", result: "00", gas: 2, note: "empty frame" },
	{ op: "MSIZE", code: "6001515059", result: "40", gas: 2, note: "unaligned MLOAD" },
	{ op: "MSIZE", code: "5f60205259", result: "40", gas: 2, note: "zero word still expands" },
	{ op: "MSIZE", code: "5f601f5359", result: "20", gas: 2, note: "last byte in first word" },
	{ op: "MSIZE", code: "5f610fff5359", result: "1000", gas: 2, note: "last writable byte" },
	{ op: "MSIZE", code: "610ff0515059", result: "1020", gas: 2, note: "zero-padded boundary read" },
	{ op: "MSIZE", code: "600161ffff60203759", result: "40", gas: 2, note: "calldata source excluded" },
	{ op: "MSIZE", code: "60215f5f3959", result: "40", gas: 2, note: "padded code copy" },
	{ op: "MSIZE", code: "600160805f5e59", result: "a0", gas: 2, note: "MCOPY source wins" },
	{ op: "MSIZE", code: "60015f60805e59", result: "a0", gas: 2, note: "MCOPY destination wins" },
	{ op: "MSIZE", code: "5f5f195f195e59", result: "00", gas: 2, note: "empty move ignores both offsets" },
	{ op: "MSIZE", code: "5f5f19a059", result: "00", gas: 2, note: "empty log" },
	{ op: "MSIZE", code: "5f60016040a159", result: "60", gas: 2, note: "log data read" },
	{ op: "MSIZE", code: "5f6040525f5f5359", result: "60", gas: 2, note: "smaller writes do not shrink memory" },
	{ op: "MUL", code: "6007600602", result: "2a", gas: 5, note: "positive product" },
	{ op: "MUL", code: `7f${MIN}600202`, result: "00", gas: 5, note: "wraps the high bit" },
	{ op: "DIV", code: "6003601104", result: "05", gas: 5, note: "truncates" },
	{ op: "DIV", code: "5f600104", result: "00", gas: 5, note: "zero denominator" },
	{ op: "DIV", code: `60027f${MAX}04`, result: MAX_SIGNED, gas: 5, note: "unsigned" },
	{ op: "SDIV", code: "600360051905", result: `${"ff".repeat(31)}fe`, gas: 5, note: "negative dividend" },
	{ op: "SDIV", code: "600119600505", result: `${"ff".repeat(31)}fe`, gas: 5, note: "towards zero" },
	{ op: "SDIV", code: `7f${MAX}7f${MIN}05`, result: MIN, gas: 5, note: "minimum over minus one" },
	{ op: "SDIV", code: "5f600105", result: "00", gas: 5, note: "zero denominator" },
	{ op: "MOD", code: "6005601106", result: "02", gas: 5, note: "remainder" },
	{ op: "MOD", code: "5f600106", result: "00", gas: 5, note: "zero denominator" },
	{ op: "SMOD", code: "600360041907", result: `${"ff".repeat(31)}fe`, gas: 5, note: "sign of dividend" },
	{ op: "SMOD", code: "600219600507", result: "02", gas: 5, note: "negative divisor" },
	{ op: "SMOD", code: "5f600107", result: "00", gas: 5, note: "zero denominator" },
	{ op: "ADDMOD", code: `600360017f${MAX}08`, result: "01", gas: 8, note: "retains carry" },
	{ op: "ADDMOD", code: "5f6001600208", result: "00", gas: 8, note: "zero modulus" },
	{ op: "MULMOD", code: `600360027f${MIN}09`, result: "01", gas: 8, note: "retains high half" },
	{ op: "MULMOD", code: "5f6001600209", result: "00", gas: 8, note: "zero modulus" },
	{ op: "SGT", code: `7f${MAX}5f13`, result: "01", gas: 3, note: "zero exceeds minus one" },
	{ op: "SGT", code: `5f7f${MIN}13`, result: "00", gas: 3, note: "negative high bit" },
	{ op: "CALLVALUE", code: "34", result: "00", gas: 2, note: "zero" },
	{ op: "CALLVALUE", code: "34", result: SEQ, gas: 2, note: "full word", value: SEQ },
	{ op: "CALLDATALOAD", code: "5f35", result: SEQ, gas: 3, note: "full word", calldata: SEQ },
	{ op: "CALLDATALOAD", code: "5f35", result: `aabb${"00".repeat(30)}`, gas: 3, note: "right pads", calldata: "aabb" },
	{ op: "CALLDATALOAD", code: "600135", result: `bb${"00".repeat(31)}`, gas: 3, note: "offset", calldata: "aabb" },
	{ op: "CALLDATALOAD", code: `7f${MAX}35`, result: "00", gas: 3, note: "huge offset", calldata: "aabb" },
	{ op: "SUB", code: "6003600503", result: "02", gas: 3, note: "5 - 3" },
	{ op: "SUB", code: "6005600303", result: `${"ff".repeat(31)}fe`, gas: 3, note: "3 - 5 wraps" },
	{ op: "LT", code: "6002600110", result: "01", gas: 3, note: "1 < 2" },
	{ op: "LT", code: "6001600210", result: "00", gas: 3, note: "2 < 1" },
	{ op: "LT", code: `60017f${MAX}10`, result: "00", gas: 3, note: "MAX < 1 unsigned" },
	{ op: "GT", code: "6001600211", result: "01", gas: 3, note: "2 > 1" },
	{ op: "GT", code: "6002600111", result: "00", gas: 3, note: "1 > 2" },
	{ op: "GT", code: `60017f${MAX}11`, result: "01", gas: 3, note: "MAX > 1 unsigned" },
	{ op: "SLT", code: `60017f${MAX}12`, result: "01", gas: 3, note: "-1 < 1" },
	{ op: "SLT", code: `7f${MAX}600112`, result: "00", gas: 3, note: "1 < -1" },
	{ op: "SLT", code: `7f${MAX_SIGNED}7f${MIN}12`, result: "01", gas: 3, note: "MIN < MAX_SIGNED" },
	{ op: "EQ", code: `7f${MAX}7f${MAX}14`, result: "01", gas: 3, note: "equal words" },
	{ op: "EQ", code: `7f${MIN}5f14`, result: "00", gas: 3, note: "high bit differs" },
	{ op: "ISZERO", code: "5f15", result: "01", gas: 3, note: "zero" },
	{ op: "ISZERO", code: `7f${MIN}15`, result: "00", gas: 3, note: "high bit set" },
	{ op: "AND", code: "61ffaa610ff016", result: "0fa0", gas: 3, note: "intersects packed fields" },
	{ op: "AND", code: `7f${MAX}7f${MIN}16`, result: MIN, gas: 3, note: "keeps bit 255" },
	{ op: "OR", code: `7f${MIN}600117`, result: `${MIN.slice(0, 62)}01`, gas: 3, note: "combines high and low bits" },
	{ op: "XOR", code: `7f${MAX}7f${MIN}18`, result: MAX_SIGNED, gas: 3, note: "toggles the sign bit" },
	{ op: "BYTE", code: `7f${SEQ}5f1a`, result: "01", gas: 3, note: "starts at most significant byte" },
	{ op: "BYTE", code: `7f${SEQ}601f1a`, result: "20", gas: 3, note: "ends at least significant byte" },
	{ op: "BYTE", code: `7f${MAX}60201a`, result: "00", gas: 3, note: "outside word" },
	{ op: "BYTE", code: `7f${MAX}7f${MAX}1a`, result: "00", gas: 3, note: "huge offset" },
	{ op: "SHL", code: "600160ff1b", result: MIN, gas: 3, note: "sets high bit" },
	{ op: "SHL", code: `7f${MAX}60011b`, result: `${"ff".repeat(31)}fe`, gas: 3, note: "drops carry" },
	{ op: "SHL", code: "60016101001b", result: "00", gas: 3, note: "shift 256" },
	{ op: "SHL", code: `60017f${MAX}1b`, result: "00", gas: 3, note: "huge shift" },
	{ op: "SAR", code: "60021960011d", result: `${"ff".repeat(31)}fe`, gas: 3, note: "rounds negative odd input down" },
	{ op: "SAR", code: `7f${MIN}60ff1d`, result: MAX, gas: 3, note: "repeats sign bit" },
	{ op: "SAR", code: `7f${MIN}7f${MAX}1d`, result: MAX, gas: 3, note: "huge negative-word shift" },
	{ op: "SAR", code: "60806101001d", result: "00", gas: 3, note: "wide shift of positive input" },
	{ op: "SIGNEXTEND", code: "61ff7f5f0b", result: "7f", gas: 5, note: "clears high bytes" },
	{ op: "SIGNEXTEND", code: "60805f0b", result: `${"ff".repeat(31)}80`, gas: 5, note: "extends int8" },
	{ op: "SIGNEXTEND", code: "61800160010b", result: `${"ff".repeat(30)}8001`, gas: 5, note: "extends int16" },
	{ op: "SIGNEXTEND", code: `7f${MIN}601f0b`, result: MIN, gas: 5, note: "full width" },
	{ op: "SIGNEXTEND", code: `60807f${MAX}0b`, result: "80", gas: 5, note: "huge index" },
	{ op: "NOT", code: "5f19", result: MAX, gas: 3, note: "zero" },
	{ op: "NOT", code: `7f${MIN}19`, result: MAX_SIGNED, gas: 3, note: "MIN" },
	{ op: "SHR", code: "61ff0060081c", result: "ff", gas: 3, note: "0xff00 >> 8" },
	{ op: "SHR", code: `7f${MIN}60ff1c`, result: "01", gas: 3, note: "logical, not arithmetic" },
	{ op: "SHR", code: `7f${MAX}6101001c`, result: "00", gas: 3, note: "shift 256" },
	{ op: "JUMP", code: "600556fefe5b602a", result: "2a", gas: 8, note: "skips INVALID" },
]

describe("EvmWasmTest dispatcher opcodes", () => {
	for (const { op, code, result, gas, note = "", calldata = "", value = "" } of [...stackCases, ...cases]) {
		it.effect(`${op} ${note}`.trim(), () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code + RETURN_TOP), calldata: bytes(calldata), value: bytes(word(value)) }
				const plain = yield* evm.execute(params)
				const traced = yield* evm.executeWithTrace(params, {})
				const asyncRun = yield* evm.executeAsync(params, {})
				for (const run of [plain, traced, asyncRun]) {
					expect(run.success).toBe(true)
					expect(toHex(run.output)).toBe(word(result))
				}
				expect(traced.gasUsed).toBe(plain.gasUsed)
				expect(Number(traced.structLogs.find((log) => log.op === op)?.gasCost)).toBe(gas)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}

	for (const [name, code] of [
		["MUL with one argument", "600102"],
		["SIGNEXTEND with one argument", "5f0b"],
		["AND with one argument", "5f16"],
		["OR with one argument", "5f17"],
		["XOR with one argument", "5f18"],
		["BYTE with one argument", "5f1a"],
		["SHL with one argument", "5f1b"],
		["SAR with one argument", "5f1d"],
		["ADDMOD without modulus", "5f5f08"],
		["MULMOD without modulus", "5f5f09"],
		["PUSH1 without data", "60"],
		["PUSH2 with one byte", "61ff"],
		["PUSH32 with 31 bytes", `7f${"01".repeat(31)}`],
		["JUMP to non-JUMPDEST", "600056"],
		["JUMP into PUSH data", "600456605b00"],
	] as const) {
		it.effect(`rejects ${name}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				expect(yield* Effect.flip(evm.execute(params))).toBeInstanceOf(WasmExecutionError)
				expect(yield* Effect.flip(evm.executeWithTrace(params, {}))).toBeInstanceOf(WasmExecutionError)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
})

describe("devnet dispatcher boundaries", () => {
	for (const [name, code, output, success] of [
		["zero-length CODECOPY ignores destination", `5f5f7f${MAX}39602a${RETURN_TOP}`, word("2a"), true],
		[
			"MLOAD keeps the high half at the memory boundary",
			`7f${SEQ}610fe052610ff051${RETURN_TOP}`,
			SEQ.slice(32) + "00".repeat(16),
			true,
		],
		["RETURN pads the final partial word", `7f${SEQ}610fe0526020610ff0f3`, SEQ.slice(32) + "00".repeat(16), true],
		["REVERT pads the final partial word", `7f${SEQ}610fe0526020610ff0fd`, SEQ.slice(32) + "00".repeat(16), false],
		["untaken JUMPI ignores invalid destination", `5f60ff57602a${RETURN_TOP}`, word("2a"), true],
	] as const) {
		it.effect(name, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				const plain = yield* evm.execute(params)
				const { structLogs, ...traced } = yield* evm.executeWithTrace(params, {})
				expect(plain.success).toBe(success)
				expect(toHex(plain.output)).toBe(output)
				expect(traced).toEqual(plain)
				expect(structLogs.reduce((sum, step) => sum + step.gasCost, 0n)).toBe(plain.gasUsed)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	for (const [name, code] of [
		["MSTORE across the memory limit", "5f610fe152"],
		["RETURN over the output limit", "6110015ff3"],
		["REVERT over the output limit", "6110015ffd"],
		["SWAP16 with only 16 words", `${PUSH_16}9f`],
		["DUP16 with only 15 words", `${PUSH_16}508f`],
	] as const) {
		it.effect(`reports ${name} with a typed error`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				expect(yield* Effect.flip(evm.execute(params))).toBeInstanceOf(WasmExecutionError)
				expect(yield* Effect.flip(evm.executeWithTrace(params, {}))).toBeInstanceOf(WasmExecutionError)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	it.effect("permits a full stack and rejects one more word", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			for (const op of ["5f", "80", "34", "58", "59", "5a", "3d"]) {
				const full = "5f".repeat(1023) + op
				expect((yield* evm.execute({ bytecode: bytes(`${full}9f`) })).success).toBe(true)
				expect((yield* Effect.flip(evm.execute({ bytecode: bytes(full + op) }))).message).toContain("stack overflow")
			}
		}).pipe(Effect.provide(EvmWasmTest)),
	)
	it.effect("charges CODECOPY per word and allocates fresh traces on replay", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const bytecode = bytes("60215f5f3900")
			const effect = evm.executeWithTrace({ bytecode, gas: 22n }, {})
			const first = yield* effect
			const second = yield* effect
			expect(first.structLogs).not.toBe(second.structLogs)
			expect(first.structLogs.map((s) => s.gasCost)).toEqual([3n, 2n, 2n, 15n, 0n])
			expect(first.gasUsed).toBe(22n)
			expect(second).toEqual(first)
			expect((yield* Effect.flip(evm.execute({ bytecode, gas: 21n }))).message).toContain("Out of gas")
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})

describe("devnet CALLDATACOPY and CODESIZE", () => {
	for (const [name, code, input, output] of [
		["copies across a word boundary", "60215f5f3760215ff3", `${SEQ}fe`, `${SEQ}fe`],
		["reads a suffix and zero pads", "600460015f3760045ff3", "aabbcc", "bbcc0000"],
		["preserves adjacent memory", `7f${MAX}5f5260025f60013760045ff3`, "ee", "ffee00ff"],
		["distinguishes missing input from code", "60015f5f3760015ff3", undefined, "00"],
		["pads a full-width source", `60017f${MAX}5f3760015ff3`, "01", "00"],
		["ignores unused offsets", `5f7f${MAX}7f${MAX}37602a${RETURN_TOP}`, "", word("2a")],
		["writes the final memory byte", "60015f610fff376001610ffff3", "dc", "dc"],
		["counts code past a return", `38${RETURN_TOP}00ff`, "face", word("0b")],
	] as const) {
		it.effect(name, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code), ...(input === undefined ? {} : { calldata: bytes(input) }) }
				const plain = yield* evm.execute(params)
				const { structLogs, ...traced } = yield* evm.executeWithTrace(params, {})
				expect(toHex(plain.output)).toBe(output)
				expect(traced).toEqual(plain)
				expect(structLogs.reduce((sum, s) => sum + s.gasCost, 0n)).toBe(plain.gasUsed)
				expect(structLogs.some((s) => s.op === (code.startsWith("38") ? "CODESIZE" : "CALLDATACOPY"))).toBe(true)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	for (const [code, message] of [
		["37", "stack underflow"],
		["5f5f37", "stack underflow"],
		["60025f610fff37", "memory out of range"],
		[`7f${MAX}5f5f37`, "memory out of range"],
	] as const) {
		it.effect(`rejects ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				expect((yield* Effect.flip(evm.execute(params))).message).toContain(`CALLDATACOPY: ${message}`)
				expect((yield* Effect.flip(evm.executeWithTrace(params, {}))).message).toContain(`CALLDATACOPY: ${message}`)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	it.effect("charges exactly two words for 33 bytes", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const bytecode = bytes("60215f5f3700")
			const trace = yield* evm.executeWithTrace({ bytecode, gas: 22n }, {})
			expect(trace.structLogs.map((s) => s.gasCost)).toEqual([3n, 2n, 2n, 15n, 0n])
			expect((yield* Effect.flip(evm.execute({ bytecode, gas: 21n }))).message).toContain("Out of gas")
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})

describe("devnet byte stores and memory moves", () => {
	for (const [name, code, expected, op, gas] of [
		["stores only the low byte", "6112ab5f5360025ff3", "ab00", "MSTORE8", 6n],
		["keeps neighboring bytes", `7f${MAX}5f525f60015360035ff3`, "ff00ff", "MSTORE8", 3n],
		["stores at the last byte", "60dc610fff536001610ffff3", "dc", "MSTORE8", 419n],
		["handles maximal values", `7f${MAX}5f5360015ff3`, "ff", "MSTORE8", 6n],
		["writes across aligned words", "6011601f5360226020536002601ff3", "1122", "MSTORE8", 6n],
		["overlap to right", `7f${SEQ}5f5260045f60015e60065ff3`, "010102030406", "MCOPY", 6n],
		["overlap to left", `7f${SEQ}5f52600460015f5e60065ff3`, "020304050506", "MCOPY", 6n],
		["clears from unwritten memory", `7f${MAX}5f526002602060015e60045ff3`, "ff0000ff", "MCOPY", 9n],
		["retains identical slices", `7f${SEQ}5f5260205f5f5e60205ff3`, SEQ, "MCOPY", 6n],
		["ignores zero length offsets", `5f7f${MAX}7f${MAX}5e60015ff3`, "00", "MCOPY", 3n],
		["charges for a partial second word", `7f${SEQ}5f5260215f60405e60216040f3`, `${SEQ}00`, "MCOPY", 18n],
	] as const) {
		it.effect(name, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				const plain = yield* evm.execute(params)
				const { structLogs, ...traced } = yield* evm.executeWithTrace(params, {})
				expect(toHex(plain.output)).toBe(expected)
				expect(traced).toEqual(plain)
				expect(structLogs.find((s) => s.op === op)?.gasCost).toBe(gas)
				expect(structLogs.reduce((sum, s) => sum + s.gasCost, 0n)).toBe(plain.gasUsed)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	for (const [code, message] of [
		["5f53", "MSTORE8: stack underflow"],
		[`7f${MAX}51`, "MLOAD: memory out of range"],
		["5f61100053", "MSTORE8: memory out of range"],
		["5f5f5e", "MCOPY: stack underflow"],
		["6002610fff5f5e", "MCOPY: memory out of range"],
		["60025f610fff5e", "MCOPY: memory out of range"],
		[`60017f${MAX}5f5e`, "MCOPY: memory out of range"],
		[`7f${MAX}5f5f5e`, "MCOPY: memory out of range"],
	] as const) {
		it.effect(`rejects invalid move or store ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				expect((yield* Effect.flip(evm.execute(params))).message).toContain(message)
				expect((yield* Effect.flip(evm.executeWithTrace(params, {}))).message).toContain(message)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
})

describe("transient storage", () => {
	for (const [label, code, value] of [
		["starts empty", "5f5c", "0"],
		["reads after a write", "602a5f5d5f5c", "2a"],
		["pops the key before the value", "600960035d60035c", "9"],
		["overwrites the same key", "600160025d600360025d60025c", "3"],
		["clears a key", "60015f5d5f5f5d5f5c", "0"],
		["keeps distinct keys", "60075f5d600860015d5f5c", "7"],
		["keeps all key bits", `600160ff5d60027f${MAX}5d60ff5c`, "1"],
		["keeps all value bits", `7f${MAX}7f${MIN}5d7f${MIN}5c`, MAX],
	] as const) {
		it.effect(label, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code + RETURN_TOP) }
				const traced = yield* evm.executeWithTrace(params, {})
				for (const run of [traced, yield* evm.execute(params), yield* evm.executeAsync(params, {})]) {
					expect(run.success).toBe(true)
					expect(toHex(run.output)).toBe(word(value))
					expect(run.storageWrites).toBeUndefined()
					expect(run.gasUsed).toBe(traced.gasUsed)
				}
				const ops = traced.structLogs.filter(({ op }) => op === "TSTORE" || op === "TLOAD")
				expect(ops.at(-1)?.op).toBe("TLOAD")
				expect(ops.map((s) => s.gasCost)).toEqual(ops.map(() => 100n))
				expect(traced.structLogs.reduce((sum, s) => sum + s.gasCost, 0n)).toBe(traced.gasUsed)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	for (const [code, message] of [
		["5c", "TLOAD: stack underflow"],
		["5d", "TSTORE: stack underflow"],
		["5f5d", "TSTORE: stack underflow"],
	] as const) {
		it.effect(`rejects incomplete operands in ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				expect((yield* Effect.flip(evm.execute(params))).message).toBe(message)
				expect((yield* Effect.flip(evm.executeWithTrace(params, {}))).message).toBe(message)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	for (const [code, gas] of [
		["5f5c", 102n],
		["5f5f5d", 104n],
	] as const) {
		it.effect(`charges exactly the available budget for ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const bytecode = bytes(code)
				expect((yield* evm.execute({ bytecode, gas })).gasUsed).toBe(gas)
				expect((yield* Effect.flip(evm.executeWithTrace({ bytecode, gas: gas - 1n }, {}))).message).toBe("Out of gas")
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	it.effect("never calls persistent storage for a transient key", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			let reads = 0
			const result = yield* evm.executeAsync(
				{ bytecode: bytes(`5f5c5f545f5c0101${RETURN_TOP}`) },
				{
					onStorageRead: () => {
						reads++
						return Effect.succeed(bytes(word("07")))
					},
				},
			)
			expect(toHex(result.output)).toBe(word("07"))
			expect(reads).toBe(1)
		}).pipe(Effect.provide(EvmWasmTest)),
	)
	for (const [exit, ok] of [
		["00", true],
		["5f5ffd", false],
	] as const) {
		it.effect(`discards writes after ${exit}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const first = yield* evm.execute({ bytecode: bytes(`602a5f5d${exit}`) })
				expect(first.success).toBe(ok)
				expect(first.storageWrites).toBeUndefined()
				const next = yield* evm.execute({ bytecode: bytes(`5f5c${RETURN_TOP}`) })
				expect(toHex(next.output)).toBe(word("00"))
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
})

describe("SELFBALANCE", () => {
	const address = bytes("a1".repeat(20))
	const caller = bytes("b2".repeat(20))
	for (const [label, code, balance, expected] of [
		["zero balance", "47", "0", "0"],
		["all balance bits", "47", MAX, MAX],
		["keeps the previous stack item", "602a4750", "a", "2a"],
		["does not add call value again", "47", "c", "c"],
		["agrees with ADDRESS BALANCE", "47303114", MIN, "1"],
	] as const) {
		it.effect(label, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code + RETURN_TOP), address, caller, value: bytes(word("5")) }
				const host = {
					onBalanceRead: (key: Uint8Array) => {
						expect(key).toEqual(address)
						return Effect.succeed(bytes(word(balance)))
					},
				}
				const traced = yield* evm.executeWithTrace(params, host)
				const result = yield* evm.executeAsync(params, host)
				expect(result.success).toBe(true)
				expect(toHex(result.output)).toBe(word(expected))
				expect(traced.output).toEqual(result.output)
				expect(traced.gasUsed).toBe(result.gasUsed)
				expect(traced.structLogs.find(({ op }) => op === "SELFBALANCE")?.gasCost).toBe(5n)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}

	it.effect("defaults the address to zero", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const result = yield* evm.executeAsync(
				{ bytecode: bytes(`47${RETURN_TOP}`), caller },
				{
					onBalanceRead: (key) => {
						expect(key).toEqual(new Uint8Array(20))
						return Effect.succeed(bytes(word("42")))
					},
				},
			)
			expect(toHex(result.output)).toBe(word("42"))
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("uses a zero balance without a host", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const result = yield* evm.execute({ bytecode: bytes(`47${RETURN_TOP}`), address })
			expect(toHex(result.output)).toBe(word("0"))
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	it.effect("accepts exactly five gas", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const result = yield* evm.execute({ bytecode: bytes("47"), gas: 5n })
			expect(result.gasUsed).toBe(5n)
			expect(result.success).toBe(true)
		}).pipe(Effect.provide(EvmWasmTest)),
	)

	for (const [label, params, message] of [
		["checks the gas limit", { gas: 4n }, "Out of gas"],
		["rejects a short address", { address: bytes("aa") }, "SELFBALANCE: expected a 20-byte address"],
		["rejects a long address", { address: bytes("aa".repeat(21)) }, "SELFBALANCE: expected a 20-byte address"],
	] as const) {
		it.effect(label, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const frame = { bytecode: bytes("47"), ...params }
				expect((yield* Effect.flip(evm.execute(frame))).message).toContain(message)
				expect((yield* Effect.flip(evm.executeWithTrace(frame, {}))).message).toContain(message)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}

	it.effect("propagates a balance read failure", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const error = new WasmExecutionError({ message: "balance unavailable" })
			const host = { onBalanceRead: () => Effect.fail(error) }
			const frame = { bytecode: bytes("47"), address }
			expect(yield* Effect.flip(evm.executeAsync(frame, host))).toBe(error)
			expect(yield* Effect.flip(evm.executeWithTrace(frame, host))).toBe(error)
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})

describe("devnet memory expansion gas", () => {
	for (const [op, code, last, gas] of [
		["MLOAD", "5f51", 6n, 8n],
		["MSTORE", "5f600152", 9n, 14n],
		["MSTORE8", "5f610fff53", 419n, 424n],
		["MCOPY", "6002603f5f5e", 15n, 23n],
		["CALLDATACOPY", "60215f5f37", 15n, 22n],
		["CODECOPY", "60215f604039", 21n, 29n],
		["LOG0", "60016060a0", 395n, 401n],
		["RETURN", "60215ff3", 6n, 11n],
		["MLOAD", "6102a151", 73n, 76n],
		["MSTORE8", "5f5f535f5f53", 3n, 17n],
		["REVERT", "60215ffd", 6n, 11n],
		["RETURN", "5f5f19f3", 0n, 7n],
	] as const) {
		it.effect(`charges the exact budget for ${op} in ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const bytecode = bytes(code)
				const plain = yield* evm.execute({ bytecode, gas })
				const { structLogs, ...traced } = yield* evm.executeWithTrace({ bytecode, gas }, {})
				expect(traced).toEqual(plain)
				expect(plain.success).toBe(op !== "REVERT")
				expect(plain.gasUsed).toBe(gas)
				expect(structLogs.at(-1)).toMatchObject({ op, gas: last, gasCost: last })
				const short = { bytecode, gas: gas - 1n }
				expect((yield* Effect.flip(evm.execute(short))).message).toBe("Out of gas")
				expect((yield* Effect.flip(evm.executeWithTrace(short, {}))).message).toBe("Out of gas")
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
})

describe("devnet GAS", () => {
	for (const [prefix, spent] of [
		["", 0],
		["600150", 5],
		["5a50", 4],
		["5f5150", 10],
		["6002603f5f5e", 23],
		["60215f5f39", 22],
		["60215f5f37", 22],
		["5f610fff53", 424],
		["60016060a0", 401],
		["5850", 4],
		["6102a15150", 78],
	] as const) {
		it.effect(`reports the remaining budget after ${prefix || "entry"} and its own charge`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const gas = (1n << 54n) + 37n
				const params = { bytecode: bytes(`${prefix}5a${RETURN_TOP}`), gas }
				const expected = gas - BigInt(spent) - 2n
				const plain = yield* evm.execute(params)
				const { structLogs, ...traced } = yield* evm.executeWithTrace(params, {})
				expect(traced).toEqual(plain)
				expect(toHex(plain.output)).toBe(word(expected.toString(16)))
				const index = structLogs.findIndex((step) => step.pc === prefix.length / 2)
				expect(structLogs[index]).toMatchObject({ op: "GAS", gas: expected + 2n, gasCost: 2n })
				expect(structLogs[index + 1]?.gas).toBe(expected)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	it.effect("accepts an exact two-gas budget and rejects one less", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const bytecode = bytes("5a00")
			const trace = yield* evm.executeWithTrace({ bytecode, gas: 2n }, {})
			expect(trace.gasUsed).toBe(2n)
			expect(trace.structLogs[1]).toMatchObject({ op: "STOP", gas: 0n, stack: [word("0")] })
			expect((yield* Effect.flip(evm.execute({ bytecode, gas: 1n }))).message).toBe("Out of gas")
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})

describe("initial return data", () => {
	for (const [code, value] of [
		["3d", "0"],
		["3d3d01", "0"],
		["3d3d3d3e59", "0"],
		[`5f5f7f${MAX}3e59`, "0"],
		["60235f525f5f5f3e5f51", "23"],
		["60015f5f375f5f5f3e3d", "0"],
	] as const) {
		it.effect(`keeps an empty return buffer for ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code + RETURN_TOP), calldata: bytes("deadbeef") }
				const plain = yield* evm.execute(params)
				const { structLogs, ...traced } = yield* evm.executeWithTrace(params, {})
				expect(toHex(plain.output)).toBe(word(value))
				expect(traced).toEqual(plain)
				expect(structLogs.reduce((total, step) => total + step.gasCost, 0n)).toBe(plain.gasUsed)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	for (const [code, reason] of [
		["3e", "stack underflow"],
		["5f3e", "stack underflow"],
		["5f5f3e", "stack underflow"],
		["5f60015f3e", "return data out of bounds"],
		["60015f5f3e", "return data out of bounds"],
		[`60017f${MAX}5f3e`, "return data out of bounds"],
		[`7f${MAX}60015f3e`, "return data out of bounds"],
	] as const) {
		it.effect(`rejects invalid return data copy ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				expect((yield* Effect.flip(evm.execute(params))).message).toBe(`RETURNDATACOPY: ${reason}`)
				expect((yield* Effect.flip(evm.executeWithTrace(params, {}))).message).toBe(`RETURNDATACOPY: ${reason}`)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	it.effect("charges exactly nine gas for three size queries and an empty copy", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const bytecode = bytes("3d3d3d3e")
			const result = yield* evm.executeWithTrace({ bytecode, gas: 9n }, {})
			expect(result.gasUsed).toBe(9n)
			expect(result.structLogs.map((step) => step.gasCost)).toEqual([2n, 2n, 2n, 3n])
			expect(result.structLogs[0]?.op).toBe("RETURNDATASIZE")
			expect(result.structLogs[3]?.op).toBe("RETURNDATACOPY")
			expect((yield* Effect.flip(evm.execute({ bytecode, gas: 8n }))).message).toBe("Out of gas")
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})

describe("EXP boundaries", () => {
	for (const code of ["0a", "5f0a"]) {
		it.effect(`rejects missing operands for ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				expect((yield* Effect.flip(evm.execute(params))).message).toBe("EXP: stack underflow")
				expect((yield* Effect.flip(evm.executeWithTrace(params, {}))).message).toBe("EXP: stack underflow")
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}
	it.effect("deducts the two-byte exponent charge before the next instruction", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const bytecode = bytes("61010060030a00")
			const result = yield* evm.executeWithTrace({ bytecode, gas: 116n }, {})
			expect(result.gasUsed).toBe(116n)
			expect(result.structLogs.at(-1)?.gas).toBe(0n)
			expect((yield* Effect.flip(evm.execute({ bytecode, gas: 115n }))).message).toBe("Out of gas")
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})

describe("KECCAK256 boundaries", () => {
	for (const [code, reason] of [
		["20", "stack underflow"],
		["5f20", "stack underflow"],
		["6002610fff20", "memory out of range"],
		[`60017f${MAX}20`, "memory out of range"],
		[`7f${MAX}5f20`, "memory out of range"],
	] as const) {
		it.effect(`rejects ${code}`, () =>
			Effect.gen(function* () {
				const evm = yield* EvmWasmService
				const params = { bytecode: bytes(code) }
				expect((yield* Effect.flip(evm.execute(params))).message).toBe(`KECCAK256: ${reason}`)
				expect((yield* Effect.flip(evm.executeWithTrace(params, {}))).message).toBe(`KECCAK256: ${reason}`)
			}).pipe(Effect.provide(EvmWasmTest)),
		)
	}

	it.effect("charges the final byte of memory once and bills the exact gas boundary", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const bytecode = bytes("6001610fff205900")
			// Two pushes, one word hashed, 128 words of memory expansion, then MSIZE.
			const gas = 6n + 36n + 416n + 2n
			const result = yield* evm.executeWithTrace({ bytecode, gas }, {})
			expect(result.gasUsed).toBe(gas)
			expect(result.structLogs.at(-1)?.stack.at(-1)).toBe(word("1000"))
			expect((yield* Effect.flip(evm.execute({ bytecode, gas: gas - 1n }))).message).toBe("Out of gas")
		}).pipe(Effect.provide(EvmWasmTest)),
	)
})
