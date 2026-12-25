// Opcodes that need only their own call frame: stack, memory, code, calldata and gas.
// The plain and traced interpreters in wasm.ts both delegate here.

import { hash } from "@tevm/voltaire/Keccak256"
import { bytesToBigint } from "./conversions.js"
import { OPCODE_GAS_COSTS, OPCODE_NAMES } from "./trace-types.js"
import type { ExecuteParams } from "./wasm.js"

/** Call frame as one opcode sees it, after memory growth and with the opcode's own gas deducted. */
export interface Frame {
	readonly params: ExecuteParams
	readonly stack: bigint[]
	readonly memory: Uint8Array
	readonly jumpDests: ReadonlySet<number>
	readonly pc: number
	readonly gasLeft: bigint
}

/** Maximum number of stack items. */
export const STACK_LIMIT = 1024

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

/**
 * Hard cap on frame memory (64 MiB). Expansion gas stops any realistic call far earlier;
 * this protects the process when eth_call supplies an enormous gas limit.
 */
const MAX_MEMORY = 1n << 26n

/** The nth stack item from the top (1 is the top), or zero when the opcode is about to underflow. */
const item = (stack: readonly bigint[], n: number): bigint => stack[stack.length - n] ?? 0n

/** End offset of the memory an opcode touches, read from the stack before it runs. */
const memoryEnd = (opcode: number, stack: readonly bigint[]): bigint => {
	let offset = item(stack, 1)
	let size: bigint
	switch (opcode) {
		case 0x51: // MLOAD
		case 0x52: // MSTORE
			size = 32n
			break
		case 0x53: // MSTORE8
			size = 1n
			break
		case 0x20: // KECCAK256
		case 0xa0: // LOG0..LOG4
		case 0xa1:
		case 0xa2:
		case 0xa3:
		case 0xa4:
		case 0xf3: // RETURN
		case 0xfd: // REVERT
			size = item(stack, 2)
			break
		case 0x5e: // MCOPY reads and writes
			if (item(stack, 2) > offset) offset = item(stack, 2)
			size = item(stack, 3)
			break
		case 0x37: // CALLDATACOPY
		case 0x39: // CODECOPY
			size = item(stack, 3)
			break
		default:
			return 0n
	}
	return size === 0n ? 0n : offset + size
}

/** Whole 32-byte words needed to hold `size` bytes. */
const wordCount = (size: bigint): bigint => (size + 31n) / 32n

const memoryGas = (words: bigint): bigint => 3n * words + (words * words) / 512n

/**
 * Grow memory in whole words to cover what the opcode touches.
 * Returns the memory and the expansion gas, or undefined when `gasLeft` cannot pay for it.
 */
export const expandMemory = (
	opcode: number,
	stack: readonly bigint[],
	memory: Uint8Array,
	gasLeft: bigint,
): { readonly memory: Uint8Array; readonly gas: bigint } | undefined => {
	const end = memoryEnd(opcode, stack)
	if (end === 0n || end <= BigInt(memory.length)) return { memory, gas: 0n }
	const words = wordCount(end)
	const gas = memoryGas(words) - memoryGas(BigInt(memory.length / 32))
	if (gas > gasLeft || words * 32n > MAX_MEMORY) return undefined

	const length = Number(words * 32n)
	if (length <= memory.buffer.byteLength) return { memory: new Uint8Array(memory.buffer, 0, length), gas }
	// Allocate ahead so that a loop appending one word at a time stays linear.
	const grown = new Uint8Array(Math.max(length, 2 * memory.buffer.byteLength, 1024))
	grown.set(memory)
	return { memory: grown.subarray(0, length), gas }
}

/** Copy source[offset..offset+size) to memory, zero-padding past the end of the source. */
const copyToMemory = (memory: Uint8Array, source: Uint8Array, dest: bigint, offset: bigint, size: bigint): void => {
	if (size === 0n) return
	const start = offset < BigInt(source.length) ? Number(offset) : source.length
	memory.fill(0, Number(dest), Number(dest + size))
	memory.set(source.subarray(start, start + Number(size)), Number(dest))
}

// ---------------------------------------------------------------------------
// Gas
// ---------------------------------------------------------------------------

/** Gas for one opcode, excluding memory growth. Call before the opcode pops its operands. */
export const opcodeGas = (opcode: number, stack: readonly bigint[]): bigint => {
	const base = OPCODE_GAS_COSTS[opcode] ?? 0n
	switch (opcode) {
		case 0x0a: {
			// EXP: 50 per exponent byte
			const exponent = item(stack, 2)
			return exponent === 0n ? base : base + 50n * BigInt(Math.ceil(exponent.toString(16).length / 2))
		}
		case 0x20: // KECCAK256: 6 per word
			return base + 6n * wordCount(item(stack, 2))
		case 0x37: // CALLDATACOPY, CODECOPY, MCOPY: 3 per word
		case 0x39:
		case 0x5e:
			return base + 3n * wordCount(item(stack, 3))
		case 0xa0: // LOG0..LOG4: 8 per data byte
		case 0xa1:
		case 0xa2:
		case 0xa3:
		case 0xa4:
			return base + 8n * item(stack, 2)
		default:
			return base
	}
}

// ---------------------------------------------------------------------------
// Opcodes
// ---------------------------------------------------------------------------

const EMPTY = new Uint8Array()
const signed = (n: bigint): bigint => BigInt.asIntN(256, n)
const bool = (value: boolean): bigint => (value ? 1n : 0n)

/** base^exponent mod 2^256 by repeated squaring. */
const power = (base: bigint, exponent: bigint): bigint => {
	let result = 1n
	let square = base
	for (let rest = exponent; rest > 0n; rest >>= 1n) {
		if (rest & 1n) result = BigInt.asUintN(256, result * square)
		square = BigInt.asUintN(256, square * square)
	}
	return result
}

/** A frame opcode. Operands arrive top of stack first. A returned value is pushed modulo 2^256. */
type FrameOp = (a: bigint, b: bigint, c: bigint, frame: Frame) => bigint | void

/** Operand count and effect of each opcode that neither jumps nor addresses the stack. */
const FRAME_OPS: Record<string, readonly [inputs: number, run: FrameOp]> = {
	MUL: [2, (a, b) => a * b],
	SUB: [2, (a, b) => a - b],
	DIV: [2, (a, b) => (b === 0n ? 0n : a / b)],
	SDIV: [2, (a, b) => (b === 0n ? 0n : signed(a) / signed(b))],
	MOD: [2, (a, b) => (b === 0n ? 0n : a % b)],
	SMOD: [2, (a, b) => (b === 0n ? 0n : signed(a) % signed(b))],
	ADDMOD: [3, (a, b, n) => (n === 0n ? 0n : (a + b) % n)],
	MULMOD: [3, (a, b, n) => (n === 0n ? 0n : (a * b) % n)],
	EXP: [2, power],
	SIGNEXTEND: [2, (size, x) => (size > 30n ? x : BigInt.asIntN(8 * (Number(size) + 1), x))],
	LT: [2, (a, b) => bool(a < b)],
	GT: [2, (a, b) => bool(a > b)],
	SLT: [2, (a, b) => bool(signed(a) < signed(b))],
	SGT: [2, (a, b) => bool(signed(a) > signed(b))],
	EQ: [2, (a, b) => bool(a === b)],
	ISZERO: [1, (a) => bool(a === 0n)],
	AND: [2, (a, b) => a & b],
	OR: [2, (a, b) => a | b],
	XOR: [2, (a, b) => a ^ b],
	NOT: [1, (a) => ~a],
	BYTE: [2, (index, x) => (index > 31n ? 0n : (x >> (8n * (31n - index))) & 0xffn)],
	SHL: [2, (shift, x) => (shift > 255n ? 0n : x << shift)],
	SHR: [2, (shift, x) => (shift > 255n ? 0n : x >> shift)],
	SAR: [2, (shift, x) => signed(x) >> (shift > 255n ? 255n : shift)],
	KECCAK256: [
		2,
		(offset, size, _c, { memory }) => bytesToBigint(hash(memory.subarray(Number(offset), Number(offset + size)))),
	],
	ADDRESS: [0, (_a, _b, _c, { params }) => bytesToBigint(params.address ?? EMPTY)],
	CALLER: [0, (_a, _b, _c, { params }) => bytesToBigint(params.caller ?? EMPTY)],
	CALLVALUE: [0, (_a, _b, _c, { params }) => bytesToBigint(params.value ?? EMPTY)],
	CALLDATALOAD: [
		1,
		(offset, _b, _c, { params }) => {
			const word = new Uint8Array(32)
			copyToMemory(word, params.calldata ?? EMPTY, 0n, offset, 32n)
			return bytesToBigint(word)
		},
	],
	CALLDATACOPY: [
		3,
		(dest, offset, size, { memory, params }) => copyToMemory(memory, params.calldata ?? EMPTY, dest, offset, size),
	],
	CODESIZE: [0, (_a, _b, _c, { params }) => BigInt(params.bytecode.length)],
	CODECOPY: [3, (dest, offset, size, { memory, params }) => copyToMemory(memory, params.bytecode, dest, offset, size)],
	POP: [1, () => {}],
	MSTORE8: [
		2,
		(offset, value, _c, { memory }) => {
			memory[Number(offset)] = Number(value & 0xffn)
		},
	],
	PC: [0, (_a, _b, _c, { pc }) => BigInt(pc)],
	MSIZE: [0, (_a, _b, _c, { memory }) => BigInt(memory.length)],
	GAS: [0, (_a, _b, _c, { gasLeft }) => gasLeft],
	MCOPY: [
		3,
		(dest, src, size, { memory }) => {
			memory.copyWithin(Number(dest), Number(src), Number(src + size))
		},
	],
	PUSH0: [0, () => 0n],
}

/**
 * Run one opcode against the frame.
 * Returns the next program counter, or an error message for an exceptional halt.
 */
export const executeFrameOp = (opcode: number, frame: Frame): number | string => {
	const { stack, pc } = frame
	const underflow = () => `${OPCODE_NAMES[opcode]}: stack underflow`

	if (opcode > 0x60 && opcode <= 0x7f) {
		// PUSH2..PUSH32: immediate bytes past the end of the code read as zero
		const end = pc + opcode - 0x5e
		let value = 0n
		for (let i = pc + 1; i < end; i++) value = (value << 8n) | BigInt(frame.params.bytecode[i] ?? 0)
		stack.push(value)
		return end
	}

	if (opcode >= 0x80 && opcode <= 0x8f) {
		// DUP1..DUP16
		const value = stack.at(0x7f - opcode)
		if (value === undefined) return underflow()
		stack.push(value)
		return pc + 1
	}

	if (opcode >= 0x90 && opcode <= 0x9f) {
		// SWAP1..SWAP16
		const top = stack.at(-1)
		const other = stack.at(0x8e - opcode)
		if (top === undefined || other === undefined) return underflow()
		stack[stack.length - 1] = other
		stack[stack.length + 0x8e - opcode] = top
		return pc + 1
	}

	if (opcode === 0x56) {
		// JUMP
		const dest = stack.pop()
		if (dest === undefined) return underflow()
		return frame.jumpDests.has(Number(dest)) ? Number(dest) : "JUMP: invalid jump destination"
	}

	const op = FRAME_OPS[OPCODE_NAMES[opcode] ?? ""]
	if (!op) return `Unsupported opcode: 0x${opcode.toString(16).padStart(2, "0")}`
	const [inputs, run] = op
	if (stack.length < inputs) return underflow()
	const [a = 0n, b = 0n, c = 0n] = stack.splice(stack.length - inputs, inputs).reverse()
	const result = run(a, b, c, frame)
	if (result !== undefined) stack.push(BigInt.asUintN(256, result))
	return pc + 1
}
