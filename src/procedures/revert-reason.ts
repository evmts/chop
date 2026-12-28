// Reads the text that Solidity puts into revert data.

import { bytesToBigint, bytesToHex } from "../evm/conversions.js"

const ERROR_SELECTOR = "0x08c379a0"
const PANIC_SELECTOR = "0x4e487b71"

/** Reasons that Solidity gives for a panic. */
const PANICS: Record<string, string> = {
	"0": "generic panic",
	"1": "assert(false)",
	"17": "arithmetic underflow or overflow",
	"18": "division or modulo by zero",
	"33": "enum overflow",
	"34": "invalid encoded storage byte array accessed",
	"49": "out-of-bounds array access; popping on an empty array",
	"50": "out-of-bounds access of an array or bytesN",
	"65": "out of memory",
	"81": "uninitialized function",
}

/** Text of a Solidity Error(string) or Panic(uint256). */
export const revertReason = (output: Uint8Array): string | undefined => {
	const selector = bytesToHex(output.slice(0, 4))
	const word = (index: number) => bytesToBigint(output.slice(4 + index * 32, 36 + index * 32))
	if (selector === PANIC_SELECTOR && output.length === 36) {
		return PANICS[String(word(0))] ?? `unknown panic code: 0x${word(0).toString(16)}`
	}
	if (selector !== ERROR_SELECTOR || output.length < 68 || word(0) !== 32n) return undefined
	const size = word(1)
	if (size > BigInt(output.length - 68)) return undefined
	return new TextDecoder().decode(output.slice(68, 68 + Number(size)))
}
