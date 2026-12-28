/**
 * Event signature support for `chop logs`.
 *
 * - parseEventSignature: parse "Transfer(address indexed from, address indexed to, uint256 value)"
 * - buildTopicFilter: turn a signature or raw topics plus filter values into eth_getLogs topics
 * - decodeEventLog: name and decode the topics and data of a matching log
 */

import { hash, hashString } from "@tevm/voltaire/Keccak256"
import { Data, Effect } from "effect"
import { Hex } from "voltaire-effect"
import {
	type AbiError,
	abiDecodeHandler,
	abiEncodeHandler,
	type HexDecodeError,
	InvalidSignatureError,
	parseSignature,
	validateHexData,
} from "./abi.js"

// ============================================================================
// Error Types
// ============================================================================

/** Error for a filter value or log that does not fit the requested event. */
export class EventFilterError extends Data.TaggedError("EventFilterError")<{
	readonly message: string
}> {}

// ============================================================================
// Types
// ============================================================================

/** One event parameter with its canonical ABI type. */
export interface EventParam {
	readonly name: string
	readonly type: string
	readonly indexed: boolean
}

/** A parsed event signature. `signature` is the canonical form hashed into `topic0`. */
export interface EventSignature {
	readonly signature: string
	readonly topic0: string
	readonly params: ReadonlyArray<EventParam>
}

/** Topics for eth_getLogs, where null matches any value. `event` is absent for raw topics. */
export interface TopicFilter {
	readonly topics: ReadonlyArray<string | null>
	readonly event?: EventSignature
}

/** A decoded event parameter, formatted for display. */
export interface DecodedEventParam {
	readonly name: string
	readonly value: string
}

/** First line of an error message. ABI errors append a documentation link. */
export const firstLine = (error: { readonly message: string }): string => error.message.split("\n")[0] ?? ""

// ============================================================================
// Signature parsing
// ============================================================================

/** Types that occupy one word. Solidity stores them in a topic unhashed. */
const isValueType = (type: string): boolean => {
	if (type === "address" || type === "bool") return true
	const [, kind, digits] = /^(u?int|bytes)([1-9]\d*)$/.exec(type) ?? []
	const size = Number(digits)
	return kind === "bytes" ? size <= 32 : size <= 256 && size % 8 === 0
}

/**
 * Parse one parameter: `<type> [indexed] [name]`.
 *
 * Unknown types are rejected. A misspelled type would otherwise hash to a topic that matches nothing.
 */
const parseParam = (text: string): Effect.Effect<EventParam, InvalidSignatureError> =>
	Effect.gen(function* () {
		const invalid = new InvalidSignatureError({
			message: `Invalid event parameter: "${text}". Expected "<type> [indexed] [name]".`,
			signature: text,
		})

		// A tuple type ends at its last parenthesis. Array brackets may follow.
		const tupleEnd = text.lastIndexOf(")") + 1
		const [suffix = "", ...words] = text.slice(tupleEnd).split(/\s+/)
		const [, base = "", brackets = ""] = /^(.*?)((?:\[\d*\])*)$/.exec(suffix) ?? []

		const indexed = words[0] === "indexed"
		const [name = "", ...extra] = indexed ? words.slice(1) : words
		if (extra.length > 0 || !/^\w*$/.test(name)) return yield* Effect.fail(invalid)

		if (tupleEnd > 0) {
			const tuple = text.slice(0, tupleEnd).replace(/^tuple/, "")
			if (!tuple.startsWith("(") || base !== "") return yield* Effect.fail(invalid)
			const { inputs } = yield* parseSignature(tuple)
			const components = yield* Effect.forEach(inputs, (input) => parseParam(input.type))
			return { name, type: `(${components.map((c) => c.type).join(",")})${brackets}`, indexed }
		}

		const canonical = base === "uint" || base === "int" ? `${base}256` : base
		if (!isValueType(canonical) && canonical !== "string" && canonical !== "bytes") return yield* Effect.fail(invalid)
		return { name, type: canonical + brackets, indexed }
	})

/**
 * Parse a Solidity event signature. Parameter names, a leading `event` and a trailing semicolon are optional.
 * Parameters must carry the `indexed` keyword to be filtered or decoded from topics.
 */
export const parseEventSignature = (sig: string): Effect.Effect<EventSignature, InvalidSignatureError> =>
	Effect.gen(function* () {
		const parsed = yield* parseSignature(
			sig
				.trim()
				.replace(/^event\s+/, "")
				.replace(/\s*;$/, ""),
		)
		if (parsed.name === "" || parsed.outputs.length > 0) {
			return yield* Effect.fail(
				new InvalidSignatureError({ message: `Invalid event signature: "${sig}"`, signature: sig }),
			)
		}

		const params = yield* Effect.forEach(parsed.inputs, (input) => parseParam(input.type))
		if (params.filter((p) => p.indexed).length > 3) {
			return yield* Effect.fail(
				new InvalidSignatureError({ message: "An event can have at most 3 indexed parameters", signature: sig }),
			)
		}

		const signature = `${parsed.name}(${params.map((p) => p.type).join(",")})`
		return { signature, topic0: Hex.fromBytes(hashString(signature)), params }
	})

// ============================================================================
// Topic filters
// ============================================================================

/** Encode one filter value as a topic. An empty value matches anything. */
const encodeTopic = (
	param: EventParam,
	value: string,
): Effect.Effect<string | null, EventFilterError | HexDecodeError> => {
	const reject = (reason: string) =>
		Effect.fail(new EventFilterError({ message: `Invalid value "${value}" for indexed ${param.type}: ${reason}` }))

	if (value === "") return Effect.succeed(null)
	// Dynamic values are stored as the hash of their bytes, without the ABI length prefix.
	if (param.type === "string") return Effect.succeed(Hex.fromBytes(hashString(value)))
	if (param.type === "bytes") return validateHexData(value).pipe(Effect.map((bytes) => Hex.fromBytes(hash(bytes))))
	if (!isValueType(param.type)) return reject("arrays and tuples can only be matched with raw topics")
	if (param.type === "address" && !/^0x[0-9a-fA-F]{40}$/.test(value)) return reject("expected a 20-byte hex address")
	if (param.type === "bool" && !/^(true|false)$/.test(value)) return reject("expected true or false")
	// BigInt reads blank text as zero
	if (value.trim() === "") return reject("expected a value")
	return abiEncodeHandler(`(${param.type})`, [value], false).pipe(Effect.catchAll((e) => reject(firstLine(e))))
}

/** Validate one raw topic. An empty value matches anything. */
const rawTopic = (value: string): Effect.Effect<string | null, EventFilterError> => {
	if (value === "") return Effect.succeed(null)
	if (/^0x[0-9a-fA-F]{64}$/.test(value)) return Effect.succeed(value)
	return Effect.fail(
		new EventFilterError({ message: `Invalid topic: "${value}". Expected an event signature or a 32-byte hex topic.` }),
	)
}

/**
 * Build the eth_getLogs topics for an event signature or a raw topic.
 *
 * With a signature, `values` are matched to the indexed parameters in order.
 * With a raw topic, `values` are the remaining raw topics.
 */
export const buildTopicFilter = (
	sigOrTopic: string,
	values: ReadonlyArray<string>,
): Effect.Effect<TopicFilter, InvalidSignatureError | EventFilterError | HexDecodeError> =>
	Effect.gen(function* () {
		if (!sigOrTopic.includes("(")) {
			if (values.length > 3) {
				return yield* Effect.fail(new EventFilterError({ message: "A log has at most 4 topics" }))
			}
			return { topics: yield* Effect.forEach([sigOrTopic, ...values], rawTopic) }
		}

		const event = yield* parseEventSignature(sigOrTopic)
		const indexed = event.params.filter((p) => p.indexed)
		if (values.length > indexed.length) {
			return yield* Effect.fail(
				new EventFilterError({
					message: `${event.signature} has ${indexed.length} indexed parameter(s), got ${values.length} filter value(s). Mark filterable parameters as "indexed".`,
				}),
			)
		}
		const encoded = yield* Effect.forEach(indexed.slice(0, values.length), (param, i) =>
			encodeTopic(param, values[i] ?? ""),
		)
		return { topics: [event.topic0, ...encoded], event }
	})

// ============================================================================
// Log decoding
// ============================================================================

/** Quote strings and escape characters that move the cursor or reorder text, since contracts choose log contents. */
const display = (type: string, value: string): string =>
	(type === "string" ? JSON.stringify(value) : value).replace(
		/[\p{Cc}\p{Bidi_Control}]/gu,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	)

/**
 * Decode a log with its event signature.
 *
 * Indexed strings, bytes, arrays and tuples are only available as hashes, so their topic is returned as is.
 * Fails when the log has a different set of indexed parameters. ERC-20 and ERC-721 `Transfer` share topic 0.
 */
export const decodeEventLog = (
	event: EventSignature,
	log: { readonly topics?: unknown; readonly data?: unknown },
): Effect.Effect<
	ReadonlyArray<DecodedEventParam>,
	EventFilterError | InvalidSignatureError | HexDecodeError | AbiError
> =>
	Effect.gen(function* () {
		const [topic0, ...topics] = Array.isArray(log.topics) ? log.topics.map(String) : []
		const indexed = event.params.filter((p) => p.indexed)
		if (topic0?.toLowerCase() !== event.topic0 || topics.length !== indexed.length) {
			return yield* Effect.fail(
				new EventFilterError({
					message: `expected ${indexed.length} indexed parameter(s), log has ${topics.length}`,
				}),
			)
		}

		const topicValues = yield* Effect.forEach(indexed, ({ type }, i) =>
			isValueType(type)
				? abiDecodeHandler(`(${type})`, topics[i] ?? "").pipe(Effect.map((v) => v.join()))
				: Effect.succeed(topics[i] ?? ""),
		)
		const dataTypes = event.params.filter((p) => !p.indexed).map((p) => p.type)
		const dataValues = yield* abiDecodeHandler(`(${dataTypes.join(",")})`, String(log.data ?? "0x"))

		let nextTopic = 0
		let nextData = 0
		return event.params.map((param, i) => ({
			name: param.name || `arg${i}`,
			value: param.indexed ? (topicValues[nextTopic++] ?? "") : display(param.type, dataValues[nextData++] ?? ""),
		}))
	})
