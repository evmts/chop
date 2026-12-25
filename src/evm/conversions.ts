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
	const bytes = new Uint8Array(clean.length / 2)
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
	}
	return bytes
}

// ---------------------------------------------------------------------------
// Bigint ↔ Bytes32
// ---------------------------------------------------------------------------

const MAX_UINT256 = 2n ** 256n - 1n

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

/**
 * Convert a storage slot to the 32-byte key the EVM uses for SLOAD and SSTORE.
 *
 * World state is keyed by the slot's exact bytes, so "0x0", "0x00" and the
 * 32-byte form must all become one key. Accepts 0x-prefixed hex of up to 32
 * bytes or a decimal number. 64 digits without a prefix are read as hex.
 * Throws ConversionError on anything else.
 */
export const slotToBytes32 = (slot: string): Uint8Array => {
	if (/^[0-9a-fA-F]{64}$/.test(slot)) return hexToBytes(slot)
	// 2^256 - 1 has 78 decimal digits
	if (/^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(slot)) {
		const value = BigInt(slot)
		if (value <= MAX_UINT256) return bigintToBytes32(value)
	}
	throw new ConversionError({
		message: `Invalid storage slot (expected 0x-prefixed hex of up to 32 bytes, or a decimal number): ${slot}`,
	})
}
