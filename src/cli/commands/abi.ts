/**
 * ABI encoding/decoding CLI commands.
 *
 * Commands:
 * - abi-encode: Encode values according to ABI types
 * - calldata: Encode function call (selector + args)
 * - abi-decode: Decode ABI-encoded data
 * - calldata-decode: Decode function calldata
 */

import { Args, Command, Options } from "@effect/cli"
import { decodeParameters, encodeParameters } from "@tevm/voltaire/Abi"
import { Console, Data, Effect } from "effect"
import { Abi, Hex } from "voltaire-effect"
import {
	jsonOption,
	handleCommandErrors as sharedHandleCommandErrors,
	validateHexData as sharedValidateHexData,
} from "../shared.js"

// ============================================================================
// Error Types
// ============================================================================

/** Error for malformed function signatures */
export class InvalidSignatureError extends Data.TaggedError("InvalidSignatureError")<{
	readonly message: string
	readonly signature: string
}> {}

/** Error for wrong number of arguments */
export class ArgumentCountError extends Data.TaggedError("ArgumentCountError")<{
	readonly message: string
	readonly expected: number
	readonly received: number
}> {}

/** Error for malformed hex data */
export class HexDecodeError extends Data.TaggedError("HexDecodeError")<{
	readonly message: string
	readonly data: string
}> {}

/** Error for ABI encoding/decoding failures from voltaire */
export class AbiError extends Data.TaggedError("AbiError")<{
	readonly message: string
	readonly cause?: unknown
}> {}

// ============================================================================
// Types
// ============================================================================

export interface ParsedSignature {
	readonly name: string
	readonly inputs: ReadonlyArray<{ readonly type: string }>
	readonly outputs: ReadonlyArray<{ readonly type: string }>
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Extract the content inside balanced parentheses starting at position `start`.
 * Returns the inner string and the index after the closing paren.
 * Handles nested parens for tuple types like `(uint256,address)`.
 */
const extractParenContent = (str: string, start: number): { content: string; end: number } | null => {
	if (str[start] !== "(") return null
	let depth = 0
	for (let i = start; i < str.length; i++) {
		if (str[i] === "(") depth++
		else if (str[i] === ")") {
			depth--
			if (depth === 0) {
				return { content: str.slice(start + 1, i), end: i + 1 }
			}
		}
	}
	return null
}

/**
 * Split a comma-separated type list respecting nested parentheses.
 * e.g. "uint256,(address,bool),bytes" → ["uint256", "(address,bool)", "bytes"]
 */
const splitTypes = (str: string): string[] => {
	if (str.trim() === "") return []
	const parts: string[] = []
	let depth = 0
	let current = ""
	for (const ch of str) {
		if (ch === "(") depth++
		else if (ch === ")") depth--
		if (ch === "," && depth === 0) {
			parts.push(current.trim())
			current = ""
		} else {
			current += ch
		}
	}
	if (current.trim() !== "") parts.push(current.trim())
	return parts
}

/**
 * Parse a human-readable function signature into structured form.
 *
 * Supported formats:
 * - `"transfer(address,uint256)"` → name + inputs
 * - `"balanceOf(address)(uint256)"` → name + inputs + outputs
 * - `"(address,uint256)"` → inputs only (no function name)
 * - `"totalSupply()"` → name with no inputs
 * - `"foo((uint256,address),bytes)"` → tuple types
 */
export const parseSignature = (sig: string): Effect.Effect<ParsedSignature, InvalidSignatureError> =>
	Effect.gen(function* () {
		const trimmed = sig.trim()
		if (!trimmed.includes("(")) {
			return yield* Effect.fail(
				new InvalidSignatureError({
					message: `Invalid signature: missing parentheses in "${sig}"`,
					signature: sig,
				}),
			)
		}

		// Find the start of the first paren group
		const parenIdx = trimmed.indexOf("(")
		const name = trimmed.slice(0, parenIdx)

		// Validate name if present
		if (name !== "" && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
			return yield* Effect.fail(
				new InvalidSignatureError({
					message: `Invalid signature format: "${sig}"`,
					signature: sig,
				}),
			)
		}

		// Extract input types (first paren group)
		const inputGroup = extractParenContent(trimmed, parenIdx)
		if (!inputGroup) {
			return yield* Effect.fail(
				new InvalidSignatureError({
					message: `Invalid signature format: "${sig}"`,
					signature: sig,
				}),
			)
		}

		// Extract output types (optional second paren group)
		let outputsStr: string | undefined
		if (inputGroup.end < trimmed.length) {
			const outputGroup = extractParenContent(trimmed, inputGroup.end)
			if (!outputGroup || outputGroup.end !== trimmed.length) {
				return yield* Effect.fail(
					new InvalidSignatureError({
						message: `Invalid signature format: "${sig}"`,
						signature: sig,
					}),
				)
			}
			outputsStr = outputGroup.content
		}

		const parseTypes = (str: string | undefined): ReadonlyArray<{ readonly type: string }> => {
			if (!str || str.trim() === "") return []
			return splitTypes(str).map((t) => ({ type: t.trim() }))
		}

		return {
			name,
			inputs: parseTypes(inputGroup.content),
			outputs: parseTypes(outputsStr),
		} satisfies ParsedSignature
	})

// Keep integer-valued decimals and exponents that JSON accepted previously.
// Never round a fraction or expand an exponent beyond a 256-bit word.
const integerToken = (source: string): string => {
	if (!/[.eE]/.test(source)) return source
	const [mantissa = "", exponent = "0"] = source.toLowerCase().split("e")
	const [whole = "", fraction = ""] = mantissa.replace(/^-/, "").split(".")
	const digits = (whole + fraction).replace(/^0+/, "")
	if (!digits) return "0"
	const places = Number(exponent) - fraction.length
	const width = digits.length + places
	if (width < 1 || width > 78 || /[1-9]/.test(digits.slice(width))) return source
	return (source.startsWith("-") ? "-" : "") + digits.slice(0, width).padEnd(width, "0")
}

// JSON.parse converts numeric tokens to Number before calling the reviver.
// Read the original spelling for integer arrays, including values over 2^53.
const parseArray = (type: string, raw: string): unknown => {
	if (!/^u?int\d*\[/.test(type)) return JSON.parse(raw)
	return JSON.parse(raw, (_key: string, value: unknown, context?: { source?: string }) => {
		if (typeof value !== "number") return value
		if (context?.source !== undefined) return integerToken(context.source)
		if (Number.isSafeInteger(value)) return String(value)
		throw new AbiError({ message: "Quote large integers on runtimes without JSON source access" })
	})
}

const coerceArray = (type: string, input: unknown): Effect.Effect<unknown, AbiError> =>
	Effect.gen(function* () {
		const bracket = type.lastIndexOf("[")
		const elementType = type.slice(0, bracket)
		const length = type.slice(bracket + 1, -1)
		// Older callers also pass each inner array as its own JSON string.
		const values =
			typeof input === "string"
				? yield* Effect.try({
						try: () => parseArray(type, input),
						catch: (error) =>
							error instanceof AbiError
								? error
								: new AbiError({
										message: `Invalid array value for type ${type}: expected JSON array, got "${input}"`,
									}),
					})
				: input
		if (!Array.isArray(values)) {
			return yield* Effect.fail(new AbiError({ message: `Invalid array value for type ${type}: expected JSON array` }))
		}
		if (length !== "" && values.length !== Number(length)) {
			return yield* Effect.fail(
				new AbiError({ message: `Expected ${length} elements for ${type}, got ${values.length}` }),
			)
		}
		return yield* Effect.forEach(values, (item: unknown) => {
			if (elementType.endsWith("]")) return coerceArray(elementType, item)
			if (Array.isArray(item)) {
				return Effect.fail(new AbiError({ message: `Unexpected nested array for ${elementType}` }))
			}
			return coerceArgValue(elementType, String(item))
		})
	})

/**
 * Coerce a CLI string argument to the appropriate Solidity type.
 * Returns an Effect to handle conversion errors gracefully.
 *
 * - `address` → `Uint8Array` (20 bytes)
 * - `uint*` / `int*` → `bigint`
 * - `bool` → `boolean`
 * - `string` → pass-through
 * - `bytes*` → `Uint8Array`
 * - `T[]` / `T[N]` → parsed JSON array, with each element coerced
 */
export const coerceArgValue = (type: string, raw: string): Effect.Effect<unknown, AbiError> => {
	if (/\[\d*\]$/.test(type)) return coerceArray(type, raw)

	if (type === "address") {
		return Effect.try({
			try: () => Hex.toBytes(raw),
			catch: (e) =>
				new AbiError({
					message: `Invalid address value: ${e instanceof Error ? e.message : String(e)}`,
				}),
		})
	}
	if (type.startsWith("uint") || type.startsWith("int")) {
		return Effect.try({
			try: () => BigInt(raw),
			catch: () =>
				new AbiError({
					message: `Invalid integer value for type ${type}: "${raw}"`,
				}),
		})
	}
	if (type === "bool") {
		return Effect.succeed(raw === "true" || raw === "1")
	}
	if (type === "string") {
		return Effect.succeed(raw)
	}
	if (type.startsWith("bytes")) {
		return Effect.try({
			try: () => Hex.toBytes(raw),
			catch: (e) =>
				new AbiError({
					message: `Invalid bytes value: ${e instanceof Error ? e.message : String(e)}`,
				}),
		})
	}
	// Tuple types and unknown types — pass through
	return Effect.succeed(raw)
}

/**
 * Format a decoded value for display.
 * Uint8Array → hex, bigint → decimal, arrays → formatted.
 */
export const formatValue = (value: unknown): string => {
	if (value instanceof Uint8Array) {
		return Hex.fromBytes(value)
	}
	if (typeof value === "bigint") {
		return value.toString()
	}
	if (Array.isArray(value)) {
		return `[${value.map(formatValue).join(", ")}]`
	}
	return String(value)
}

/**
 * Cast parsed types to voltaire Parameter[] for type compatibility.
 * At runtime the values are equivalent — this bridges our dynamic
 * string parsing with voltaire's branded AbiType union.
 *
 * Note: voltaire has two `Parameter` types (class vs type alias) that are
 * incompatible at the TS level. We cast through `any` to bridge both.
 */
// biome-ignore lint/suspicious/noExplicitAny: bridges dynamic string types to voltaire's branded AbiType union
export const toParams = (types: ReadonlyArray<{ readonly type: string }>): any => types

/**
 * Build an ABI function item from a parsed signature.
 * Uses `any` return to satisfy both voltaire's `encodeFunction` and
 * `decodeFunction` which expect different internal Parameter types.
 */
// biome-ignore lint/suspicious/noExplicitAny: bridges dynamic string types to voltaire's branded ABI item type
export const buildAbiItem = (sig: ParsedSignature): any => ({
	type: "function" as const,
	name: sig.name,
	stateMutability: "nonpayable" as const,
	inputs: sig.inputs.map((p, i) => ({ type: p.type, name: `arg${i}` })),
	outputs: sig.outputs.map((p, i) => ({ type: p.type, name: `out${i}` })),
})

/**
 * Validate hex string and convert to bytes.
 */
export const validateHexData = (data: string): Effect.Effect<Uint8Array, HexDecodeError> =>
	sharedValidateHexData(data, (message, d) => new HexDecodeError({ message, data: d }))

/**
 * Validate argument count matches expected parameter count.
 */
export const validateArgCount = (expected: number, received: number): Effect.Effect<void, ArgumentCountError> =>
	expected !== received
		? Effect.fail(
				new ArgumentCountError({
					message: `Expected ${expected} argument${expected !== 1 ? "s" : ""}, got ${received}`,
					expected,
					received,
				}),
			)
		: Effect.void

/**
 * Wrap raw encodeParameters in Effect.try for proper error handling.
 */
const safeEncodeParameters = (
	// biome-ignore lint/suspicious/noExplicitAny: bridges dynamic types to voltaire's branded ABI type
	params: any,
	values: [unknown, ...unknown[]],
): Effect.Effect<Uint8Array, AbiError> =>
	Effect.try({
		try: () => encodeParameters(params, values),
		catch: (e) =>
			new AbiError({
				message: `ABI encoding failed: ${e instanceof Error ? e.message : String(e)}`,
				cause: e,
			}),
	})

/**
 * Wrap raw decodeParameters in Effect.try for proper error handling.
 */
const safeDecodeParameters = (
	// biome-ignore lint/suspicious/noExplicitAny: bridges dynamic types to voltaire's branded ABI type
	params: any,
	data: Uint8Array,
): Effect.Effect<unknown, AbiError> =>
	Effect.try({
		try: () => decodeParameters(params, data),
		catch: (e) =>
			new AbiError({
				message: `ABI decoding failed: ${e instanceof Error ? e.message : String(e)}`,
				cause: e,
			}),
	})

/**
 * Map voltaire-effect errors (which lack proper _tag) to our AbiError.
 * Used as a catchAll fallback after catching our own tagged errors.
 */
const mapExternalError = (e: unknown): Effect.Effect<never, AbiError> =>
	Effect.fail(
		new AbiError({
			message: e instanceof Error ? e.message : String(e),
			cause: e,
		}),
	)

/**
 * Unified error handler for all ABI commands.
 * Prints the error message to stderr and re-fails so the CLI exits non-zero.
 * Catches both our tagged errors and voltaire-effect errors.
 */
const handleCommandErrors = sharedHandleCommandErrors

// jsonOption imported from ../shared.js

// ============================================================================
// Handler Logic (testable, separated from CLI wiring)
// ============================================================================

/** Core abi-encode logic: returns encoded hex string. */
export const abiEncodeHandler = (
	sig: string,
	argsArray: ReadonlyArray<string>,
	packed: boolean,
): Effect.Effect<string, InvalidSignatureError | ArgumentCountError | AbiError> =>
	Effect.gen(function* () {
		const parsed = yield* parseSignature(sig)
		yield* validateArgCount(parsed.inputs.length, argsArray.length)
		// biome-ignore lint/style/noNonNullAssertion: index is safe — validated by validateArgCount above
		const coerced = yield* Effect.all(parsed.inputs.map((p, i) => coerceArgValue(p.type, argsArray[i]!)))

		return packed
			? yield* Abi.encodePacked(
					parsed.inputs.map((p) => p.type),
					coerced,
				).pipe(Effect.catchAll(mapExternalError))
			: Hex.fromBytes(yield* safeEncodeParameters(toParams(parsed.inputs), coerced as [unknown, ...unknown[]]))
	})

/** Core calldata logic: returns encoded calldata hex string. */
export const calldataHandler = (
	sig: string,
	argsArray: ReadonlyArray<string>,
): Effect.Effect<string, InvalidSignatureError | ArgumentCountError | AbiError> =>
	Effect.gen(function* () {
		const parsed = yield* parseSignature(sig)

		if (parsed.name === "") {
			return yield* Effect.fail(
				new InvalidSignatureError({
					message: "calldata command requires a function name in the signature",
					signature: sig,
				}),
			)
		}

		yield* validateArgCount(parsed.inputs.length, argsArray.length)
		// biome-ignore lint/style/noNonNullAssertion: index is safe — validated by validateArgCount above
		const coerced = yield* Effect.all(parsed.inputs.map((p, i) => coerceArgValue(p.type, argsArray[i]!)))

		const abiItem = buildAbiItem(parsed)
		return yield* Abi.encodeFunction([abiItem], parsed.name, coerced).pipe(Effect.catchAll(mapExternalError))
	})

/** Core abi-decode logic: returns array of formatted decoded values. */
export const abiDecodeHandler = (
	sig: string,
	data: string,
): Effect.Effect<ReadonlyArray<string>, InvalidSignatureError | HexDecodeError | AbiError> =>
	Effect.gen(function* () {
		const parsed = yield* parseSignature(sig)
		const bytes = yield* validateHexData(data)
		const types = parsed.outputs.length > 0 ? parsed.outputs : parsed.inputs
		const decoded = yield* safeDecodeParameters(toParams(types), bytes)
		return Array.from(decoded as ArrayLike<unknown>).map(formatValue)
	})

/** Core calldata-decode result shape. */
export interface CalldataDecodeResult {
	readonly name: string
	readonly signature: string
	readonly args: ReadonlyArray<string>
}

/** Core calldata-decode logic: returns decoded name + args. */
export const calldataDecodeHandler = (
	sig: string,
	data: string,
): Effect.Effect<CalldataDecodeResult, InvalidSignatureError | HexDecodeError | AbiError> =>
	Effect.gen(function* () {
		const parsed = yield* parseSignature(sig)
		const bytes = yield* validateHexData(data)

		if (parsed.name === "") {
			return yield* Effect.fail(
				new InvalidSignatureError({
					message: "calldata-decode requires a function name in the signature",
					signature: sig,
				}),
			)
		}

		const abiItem = buildAbiItem(parsed)
		const decoded = yield* Abi.decodeFunction([abiItem], bytes).pipe(Effect.catchAll(mapExternalError))
		const formattedArgs = Array.from(decoded.params as ArrayLike<unknown>).map(formatValue)

		return {
			name: decoded.name,
			signature: `${decoded.name}(${parsed.inputs.map((p) => p.type).join(",")})`,
			args: formattedArgs,
		} satisfies CalldataDecodeResult
	})

// ============================================================================
// Commands
// ============================================================================

/**
 * `chop abi-encode <sig> [args...]`
 *
 * Encode values according to the parameter types in the signature.
 * Use `--packed` for tightly-packed encoding (non-standard).
 */
export const abiEncodeCommand = Command.make(
	"abi-encode",
	{
		sig: Args.text({ name: "sig" }).pipe(Args.withDescription("Function signature, e.g. 'transfer(address,uint256)'")),
		args: Args.text({ name: "args" }).pipe(Args.withDescription("Values to encode"), Args.repeated),
		packed: Options.boolean("packed").pipe(Options.withDescription("Use packed (non-standard) encoding")),
		json: jsonOption,
	},
	({ sig, args: argsArray, packed, json }) =>
		Effect.gen(function* () {
			const result = yield* abiEncodeHandler(sig, argsArray, packed)
			if (json) {
				yield* Console.log(JSON.stringify({ result }))
			} else {
				yield* Console.log(result)
			}
		}).pipe(handleCommandErrors),
).pipe(Command.withDescription("ABI-encode values according to a function signature"))

/**
 * `chop calldata <sig> [args...]`
 *
 * Produce a full calldata blob: 4-byte selector + ABI-encoded args.
 */
export const calldataCommand = Command.make(
	"calldata",
	{
		sig: Args.text({ name: "sig" }).pipe(Args.withDescription("Function signature, e.g. 'transfer(address,uint256)'")),
		args: Args.text({ name: "args" }).pipe(Args.withDescription("Values to encode"), Args.repeated),
		json: jsonOption,
	},
	({ sig, args: argsArray, json }) =>
		Effect.gen(function* () {
			const result = yield* calldataHandler(sig, argsArray)
			if (json) {
				yield* Console.log(JSON.stringify({ result }))
			} else {
				yield* Console.log(result)
			}
		}).pipe(handleCommandErrors),
).pipe(Command.withDescription("Encode function calldata (selector + ABI args)"))

/**
 * `chop abi-decode <sig> <data>`
 *
 * Decode ABI-encoded data according to the types in the signature.
 * If the signature has output types `fn(inputs)(outputs)`, those are used.
 * Otherwise the input types are used.
 */
export const abiDecodeCommand = Command.make(
	"abi-decode",
	{
		sig: Args.text({ name: "sig" }).pipe(Args.withDescription("Function signature, e.g. 'transfer(address,uint256)'")),
		data: Args.text({ name: "data" }).pipe(Args.withDescription("Hex-encoded data to decode")),
		json: jsonOption,
	},
	({ sig, data, json }) =>
		Effect.gen(function* () {
			const formatted = yield* abiDecodeHandler(sig, data)
			if (json) {
				yield* Console.log(JSON.stringify({ result: formatted }))
			} else {
				for (const v of formatted) {
					yield* Console.log(v)
				}
			}
		}).pipe(handleCommandErrors),
).pipe(Command.withDescription("Decode ABI-encoded data"))

/**
 * `chop calldata-decode <sig> <data>`
 *
 * Decode function calldata: match the 4-byte selector, decode args.
 */
export const calldataDecodeCommand = Command.make(
	"calldata-decode",
	{
		sig: Args.text({ name: "sig" }).pipe(Args.withDescription("Function signature, e.g. 'transfer(address,uint256)'")),
		data: Args.text({ name: "data" }).pipe(Args.withDescription("Hex-encoded calldata to decode")),
		json: jsonOption,
	},
	({ sig, data, json }) =>
		Effect.gen(function* () {
			const decoded = yield* calldataDecodeHandler(sig, data)
			if (json) {
				yield* Console.log(JSON.stringify({ name: decoded.name, args: decoded.args }))
			} else {
				yield* Console.log(decoded.signature)
				for (const v of decoded.args) {
					yield* Console.log(v)
				}
			}
		}).pipe(handleCommandErrors),
).pipe(Command.withDescription("Decode function calldata"))

// ============================================================================
// Exports
// ============================================================================

/** All ABI-related subcommands for registration with the root command. */
export const abiCommands = [abiEncodeCommand, calldataCommand, abiDecodeCommand, calldataDecodeCommand] as const
