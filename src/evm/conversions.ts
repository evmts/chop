/**
 * Pure conversion utilities between EVM byte representations and
 * WorldState string/bigint representations.
 *
 * No Effect dependencies — all functions are pure and synchronous.
 */

import { ConversionError } from "./errors.js"

// ---------------------------------------------------------------------------
// Bytes ↔ Hex
// ---------------------------------------------------------------------------

/** Convert Uint8Array to 0x-prefixed lowercase hex string. */
export const bytesToHex = (bytes: Uint8Array): string =>
	`0x${Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("")}`

/** Convert 0x-prefixed hex string to Uint8Array. Throws ConversionError on malformed input. */
export const hexToBytes = (hex: string): Uint8Array => {
	const clean = hex.startsWith("0x") ? hex.slice(2) : hex
	if (clean.length % 2 !== 0) {
		throw new ConversionError({ message: `hexToBytes: odd-length hex string: ${hex}` })
	}
	if (!/^[0-9a-f]*$/i.test(clean)) throw new ConversionError({ message: "Invalid hex data" })
	const bytes = new Uint8Array(clean.length / 2)
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
	}
	return bytes
}

// ---------------------------------------------------------------------------
// Bigint ↔ Bytes32
// ---------------------------------------------------------------------------

/** Convert bigint to 32-byte big-endian Uint8Array. */
export const bigintToBytes32 = (n: bigint): Uint8Array => {
	const bytes = new Uint8Array(32)
	let val = n < 0n ? 0n : n
	for (let i = 31; i >= 0; i--) {
		bytes[i] = Number(val & 0xffn)
		val >>= 8n
	}
	return bytes
}

/** Convert big-endian Uint8Array to bigint. */
export const bytesToBigint = (bytes: Uint8Array): bigint => {
	let result = 0n
	for (let i = 0; i < bytes.length; i++) {
		const byte = bytes[i] ?? 0
		result = (result << 8n) | BigInt(byte)
	}
	return result
}

export const unsigned = (value: unknown): bigint => {
	if (
		typeof value !== "bigint" &&
		!(typeof value === "number" && Number.isSafeInteger(value)) &&
		!(typeof value === "string" && /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(value))
	) {
		throw new ConversionError({ message: "Expected an unsigned integer" })
	}
	const n = BigInt(value as string | number | bigint)
	if (n < 0n || n >= 1n << 256n) throw new ConversionError({ message: "Quantity outside uint256 range" })
	return n
}

export const addressHex = (value: unknown): string => {
	if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
		throw new ConversionError({ message: "Expected a 20-byte address" })
	}
	return value.toLowerCase()
}

export const byteData = (value: unknown): string => {
	if (typeof value !== "string" || !value.startsWith("0x")) {
		throw new ConversionError({ message: "Expected 0x-prefixed byte data" })
	}
	hexToBytes(value)
	return value.toLowerCase()
}

export const slotBytes = (value: unknown): Uint8Array => bigintToBytes32(unsigned(value))
