// Trace types for debug_* RPC methods.
// Defines the structured output of EVM execution tracing.

// ---------------------------------------------------------------------------
// Opcode name mapping
// ---------------------------------------------------------------------------

/** Map opcode byte values to human-readable names. */
export const OPCODE_NAMES: Record<number, string> = {
	0: "STOP",
	1: "ADD",
	49: "BALANCE",
	54: "CALLDATASIZE",
	57: "CODECOPY",
	81: "MLOAD",
	82: "MSTORE",
	84: "SLOAD",
	85: "SSTORE",
	87: "JUMPI",
	91: "JUMPDEST",
	96: "PUSH1",
	160: "LOG0",
	161: "LOG1",
	162: "LOG2",
	163: "LOG3",
	164: "LOG4",
	243: "RETURN",
	253: "REVERT",
	254: "INVALID",
}

/** Gas cost per opcode for the mini EVM interpreter. */
export const OPCODE_GAS_COSTS: Record<number, bigint> = {
	0: 0n, // STOP
	1: 3n, // ADD
	49: 100n, // BALANCE
	54: 2n, // CALLDATASIZE
	57: 3n, // CODECOPY (plus 3 per word)
	81: 3n, // MLOAD
	82: 3n, // MSTORE
	84: 2100n, // SLOAD
	85: 20000n, // SSTORE (flat)
	87: 10n, // JUMPI
	91: 1n, // JUMPDEST
	96: 3n, // PUSH1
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
