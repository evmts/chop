// Trace types for debug_* RPC methods.
// Defines the structured output of EVM execution tracing.

// ---------------------------------------------------------------------------
// Opcode name mapping
// ---------------------------------------------------------------------------

/** Table entries for `count` consecutive opcodes such as DUP1..DUP16, numbered from 1. */
const family = <T>(first: number, count: number, entry: (n: number) => T): Record<number, T> =>
	Object.fromEntries(Array.from({ length: count }, (_, i) => [first + i, entry(i + 1)]))

/** Map opcode byte values to human-readable names. */
export const OPCODE_NAMES: Record<number, string> = {
	0: "STOP",
	1: "ADD",
	2: "MUL",
	3: "SUB",
	4: "DIV",
	5: "SDIV",
	6: "MOD",
	7: "SMOD",
	8: "ADDMOD",
	9: "MULMOD",
	10: "EXP",
	11: "SIGNEXTEND",
	16: "LT",
	17: "GT",
	18: "SLT",
	19: "SGT",
	20: "EQ",
	21: "ISZERO",
	22: "AND",
	23: "OR",
	24: "XOR",
	25: "NOT",
	26: "BYTE",
	27: "SHL",
	28: "SHR",
	29: "SAR",
	32: "KECCAK256",
	48: "ADDRESS",
	49: "BALANCE",
	51: "CALLER",
	52: "CALLVALUE",
	53: "CALLDATALOAD",
	54: "CALLDATASIZE",
	55: "CALLDATACOPY",
	56: "CODESIZE",
	57: "CODECOPY",
	80: "POP",
	81: "MLOAD",
	82: "MSTORE",
	83: "MSTORE8",
	84: "SLOAD",
	85: "SSTORE",
	86: "JUMP",
	87: "JUMPI",
	88: "PC",
	89: "MSIZE",
	90: "GAS",
	91: "JUMPDEST",
	94: "MCOPY",
	95: "PUSH0",
	...family(96, 32, (n) => `PUSH${n}`),
	...family(128, 16, (n) => `DUP${n}`),
	...family(144, 16, (n) => `SWAP${n}`),
	160: "LOG0",
	161: "LOG1",
	162: "LOG2",
	163: "LOG3",
	164: "LOG4",
	243: "RETURN",
	253: "REVERT",
	254: "INVALID",
}

/** Base gas cost per opcode for the mini EVM interpreter. Memory growth is charged separately. */
export const OPCODE_GAS_COSTS: Record<number, bigint> = {
	0: 0n, // STOP
	1: 3n, // ADD
	2: 5n, // MUL
	3: 3n, // SUB
	4: 5n, // DIV
	5: 5n, // SDIV
	6: 5n, // MOD
	7: 5n, // SMOD
	8: 8n, // ADDMOD
	9: 8n, // MULMOD
	10: 10n, // EXP (plus 50 per exponent byte)
	11: 5n, // SIGNEXTEND
	...family(16, 14, () => 3n), // LT..SAR
	32: 30n, // KECCAK256 (plus 6 per word)
	48: 2n, // ADDRESS
	49: 100n, // BALANCE
	51: 2n, // CALLER
	52: 2n, // CALLVALUE
	53: 3n, // CALLDATALOAD
	54: 2n, // CALLDATASIZE
	55: 3n, // CALLDATACOPY (plus 3 per word)
	56: 2n, // CODESIZE
	57: 3n, // CODECOPY (plus 3 per word)
	80: 2n, // POP
	81: 3n, // MLOAD
	82: 3n, // MSTORE
	83: 3n, // MSTORE8
	84: 2100n, // SLOAD
	85: 20000n, // SSTORE (flat)
	86: 8n, // JUMP
	87: 10n, // JUMPI
	88: 2n, // PC
	89: 2n, // MSIZE
	90: 2n, // GAS
	91: 1n, // JUMPDEST
	94: 3n, // MCOPY (plus 3 per word)
	95: 2n, // PUSH0
	...family(96, 64, () => 3n), // PUSH1..PUSH32, DUP1..DUP16, SWAP1..SWAP16
	160: 375n, // LOG0 (plus 8 per data byte)
	161: 750n, // LOG1 (plus 8 per data byte)
	162: 1125n, // LOG2 (plus 8 per data byte)
	163: 1500n, // LOG3 (plus 8 per data byte)
	164: 1875n, // LOG4 (plus 8 per data byte)
	243: 0n, // RETURN
	253: 0n, // REVERT
	254: 0n, // INVALID
}

// ---------------------------------------------------------------------------
// Trace result types
// ---------------------------------------------------------------------------

/** A single step in the EVM execution trace (structLog entry). */
export interface StructLog {
	/** Program counter before executing this opcode. */
	readonly pc: number
	/** Opcode name (e.g. "PUSH1", "MSTORE"). */
	readonly op: string
	/** Remaining gas before executing this opcode. */
	readonly gas: bigint
	/** Gas cost of this opcode. */
	readonly gasCost: bigint
	/** Call depth (1 for top-level). */
	readonly depth: number
	/** Stack snapshot as 64-char zero-padded hex strings (no 0x prefix). */
	readonly stack: readonly string[]
	/** Memory snapshot (empty array in mini EVM). */
	readonly memory: readonly string[]
	/** Storage changes (empty object in mini EVM). */
	readonly storage: Record<string, string>
}

/** Result of a trace operation (debug_traceTransaction / debug_traceCall). */
export interface TraceResult {
	/** Total gas consumed. */
	readonly gas: bigint
	/** Whether execution failed (REVERT or error). */
	readonly failed: boolean
	/** Return data as hex string. */
	readonly returnValue: string
	/** Step-by-step execution trace. */
	readonly structLogs: readonly StructLog[]
}

/** Tracer configuration options. */
export interface TracerConfig {
	/** If true, omit storage from structLogs. */
	readonly disableStorage?: boolean
	/** If true, omit memory from structLogs. */
	readonly disableMemory?: boolean
	/** If true, omit stack from structLogs. */
	readonly disableStack?: boolean
}
