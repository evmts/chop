// Reads the block, state override and block override arguments of JSON-RPC requests.
// A field that the node cannot apply fails the request, because ignoring it would return a wrong answer.

import { Effect } from "effect"
import { bigintToBytes32, bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { AccountOverride, BlockOverrides, StateOverrides } from "../handlers/overrides.js"
import type { BlockRef } from "../handlers/stateAt.js"
import { InvalidParamsError } from "./errors.js"

const invalid = (message: string) => new InvalidParamsError({ message })

const parse = <A>(read: () => A): Effect.Effect<A, InvalidParamsError> =>
	Effect.try({ try: read, catch: (e) => (e instanceof InvalidParamsError ? e : invalid(String(e))) })

const record = (value: unknown, what: string): Record<string, unknown> => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${what} must be an object`)
	return value as Record<string, unknown>
}

const hex = (value: unknown, what: string, minBytes: number, maxBytes = minBytes): Uint8Array => {
	if (typeof value !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(value)) throw invalid(`${what} must be 0x hex bytes`)
	const bytes = hexToBytes(value)
	if (bytes.length < minBytes || bytes.length > maxBytes) throw invalid(`${what} has the wrong length`)
	return bytes
}

const quantity = (value: unknown, what: string): bigint => {
	if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw invalid(`${what} must be a hex quantity`)
	return BigInt(value)
}

/** Read a 20-byte address. */
export const addressParam = (value: unknown, what = "Address"): Effect.Effect<string, InvalidParamsError> =>
	parse(() => bytesToHex(hex(value, what, 20)))

/** Read a block tag, a hex number or an EIP-1898 object. Nothing selects the current state. */
export const blockParam = (value: unknown): Effect.Effect<{ block?: BlockRef }, InvalidParamsError> =>
	parse(() => {
		if (value == null) return {}
		if (typeof value === "string") return { block: value }
		const { blockNumber, blockHash } = record(value, "Block")
		if (typeof blockHash === "string" && blockNumber === undefined)
			return { block: { blockHash: blockHash.toLowerCase() } }
		if (typeof blockNumber === "string" && blockHash === undefined) return { block: { blockNumber } }
		throw invalid("Block must hold either blockNumber or blockHash")
	})

const slotsOf = (value: unknown): ReadonlyMap<string, bigint> =>
	new Map(
		Object.entries(record(value, "Storage override")).map(([slot, word]) => [
			`0x${quantity(slot, "Storage slot").toString(16).padStart(64, "0")}`,
			quantity(word, "Storage value"),
		]),
	)

const accountOverride = (value: unknown): AccountOverride => {
	const { balance, nonce, code, state, stateDiff, ...rest } = record(value, "Account override")
	const [unsupported] = Object.keys(rest)
	if (unsupported) throw invalid(`State override field ${unsupported} is not supported`)
	if (state != null && stateDiff != null) throw invalid("An account override takes state or stateDiff, not both")
	return {
		...(balance == null ? {} : { balance: quantity(balance, "balance") }),
		...(nonce == null ? {} : { nonce: quantity(nonce, "nonce") }),
		...(code == null ? {} : { code: hex(code, "code", 0, Number.POSITIVE_INFINITY) }),
		...(stateDiff == null ? {} : { slots: slotsOf(stateDiff) }),
		...(state == null ? {} : { slots: slotsOf(state), replaceStorage: true }),
	}
}

const stateOverridesParam = (value: unknown): StateOverrides =>
	new Map(
		Object.entries(record(value, "State overrides")).map(([address, account]) => {
			hex(address, "Override address", 20)
			return [address.toLowerCase(), accountOverride(account)]
		}),
	)

/** Geth's field names and the older ones that some clients send. */
const BLOCK_FIELDS: Record<string, (value: unknown) => BlockOverrides> = {
	number: (value) => ({ number: quantity(value, "number") }),
	time: (value) => ({ timestamp: quantity(value, "time") }),
	gasLimit: (value) => ({ gasLimit: quantity(value, "gasLimit") }),
	feeRecipient: (value) => ({ coinbase: hex(value, "feeRecipient", 20) }),
	coinbase: (value) => ({ coinbase: hex(value, "coinbase", 20) }),
	prevRandao: (value) => ({ prevRandao: bigintToBytes32(quantity(value, "prevRandao")) }),
	random: (value) => ({ prevRandao: bigintToBytes32(quantity(value, "random")) }),
	baseFeePerGas: (value) => ({ baseFee: quantity(value, "baseFeePerGas") }),
	baseFee: (value) => ({ baseFee: quantity(value, "baseFee") }),
	blobBaseFee: (value) => ({ blobBaseFee: quantity(value, "blobBaseFee") }),
}

const blockOverridesParam = (value: unknown): BlockOverrides =>
	Object.entries(record(value, "Block overrides"))
		.filter(([, field]) => field != null)
		.reduce<BlockOverrides>((overrides, [name, field]) => {
			const read = Object.hasOwn(BLOCK_FIELDS, name) ? BLOCK_FIELDS[name] : undefined
			if (!read) throw invalid(`Block override field ${name} is not supported`)
			return Object.assign(overrides, read(field))
		}, {})

/** Read both kinds of overrides. */
export const overrideParams = (
	state: unknown,
	block: unknown,
): Effect.Effect<{ stateOverrides?: StateOverrides; blockOverrides?: BlockOverrides }, InvalidParamsError> =>
	parse(() => ({
		...(state == null ? {} : { stateOverrides: stateOverridesParam(state) }),
		...(block == null ? {} : { blockOverrides: blockOverridesParam(block) }),
	}))
