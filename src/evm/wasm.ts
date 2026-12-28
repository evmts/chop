import { hash as keccak256 } from "@tevm/voltaire/Keccak256"
import { Context, Effect, Layer, type Scope } from "effect"
import type { CallFrame } from "./call-tracer.js"
import { bigintToBytes32, bytesToBigint } from "./conversions.js"
import { WasmExecutionError, WasmLoadError } from "./errors.js"
import { OPCODE_GAS_COSTS, OPCODE_NAMES, type StructLog } from "./trace-types.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Header fields and chain ID that executing code can read. */
export interface BlockContext {
	readonly number: bigint
	readonly timestamp: bigint
	readonly gasLimit: bigint
	readonly baseFee: bigint
	/** Block producer address (20 bytes). */
	readonly coinbase: Uint8Array
	readonly chainId: bigint
	/** PREVRANDAO (32 bytes). Defaults to zero. */
	readonly prevRandao?: Uint8Array
	/** BLOBBASEFEE in wei. Defaults to one, the lowest possible. */
	readonly blobBaseFee?: bigint
}

/** EIP-2930 accounts and storage slots that start warm. */
export type AccessList = readonly { readonly address: Uint8Array; readonly storageKeys: readonly Uint8Array[] }[]

/** Parameters for EVM bytecode execution. */
export interface ExecuteParams {
	/** Code to run, or init code when `create` is set. Defaults to the code stored at `address`. */
	readonly bytecode?: Uint8Array
	/** Run `bytecode` as init code and return the code it deploys. The new address comes from `nonce`. */
	readonly create?: boolean
	/** Caller address (20 bytes). Defaults to zero address. */
	readonly caller?: Uint8Array
	/** Contract address (20 bytes). Defaults to zero address. */
	readonly address?: Uint8Array
	/** Value transferred (32 bytes, big-endian). Defaults to 0. */
	readonly value?: Uint8Array
	/** Calldata appended to bytecode execution context. */
	readonly calldata?: Uint8Array
	/** Gas limit. Defaults to 10_000_000. */
	readonly gas?: bigint
	/** Block the code runs in. Every field reads as zero when omitted. The WASM adapter ignores it. */
	readonly block?: BlockContext
	/** Effective gas price in wei. Defaults to 0. The WASM adapter ignores it. */
	readonly gasPrice?: bigint
	/** Transaction nonce of the caller. Defaults to the caller's stored nonce. */
	readonly nonce?: bigint
	/** Gas payment withheld from the caller's balance while the code runs. */
	readonly prepaidGas?: bigint
	readonly accessList?: AccessList
	/** Report the accounts and slots the code accessed. */
	readonly recordAccess?: boolean
	/** Report the tree of calls the code made. */
	readonly recordCalls?: boolean
}

/** Result of EVM execution. */
export interface ExecuteResult {
	/** Whether execution completed without error (STOP/RETURN). */
	readonly success: boolean
	/** Output data (RETURN data). */
	readonly output: Uint8Array
	/** Gas consumed during execution. */
	readonly gasUsed: bigint
	/**
	 * Storage writes from a successful execution, one per written slot.
	 * Nothing is persisted by the EVM; transaction callers commit these and eth_call drops them.
	 */
	readonly storageWrites?: readonly StorageWrite[]
	/** Logs emitted by a successful execution, in emission order. Omitted when there are none. */
	readonly logs?: readonly ExecutionLog[]
	/** Why execution stopped, such as "out of gas". Omitted on success and on REVERT. */
	readonly halt?: string
	/** Gas refund counter, before the EIP-3529 cap. */
	readonly refund?: bigint
	/** Address of the contract that `create` deployed. */
	readonly createdAddress?: Uint8Array
	/** Accounts to remove, with their storage, before applying the writes. */
	readonly deletedAccounts?: readonly Uint8Array[]
	/** Host state the code read, enough to run it again after the chain moves on. */
	readonly reads?: HostReads
	/** Final values of every account that execution changed. */
	readonly accountWrites?: readonly AccountWrite[]
	/** With `recordAccess`, storage slots by account, both as 0x hex. Leaves out accounts that start warm. */
	readonly accessed?: ReadonlyMap<string, ReadonlySet<string>>
	/** With `recordCalls`, the outermost call, which holds the others. */
	readonly call?: CallFrame
}

/** Log entry emitted by LOG0..LOG4 during execution. */
export interface ExecutionLog {
	/** Emitting contract address (20 bytes). */
	readonly address: Uint8Array
	/** Zero to four topics (32 bytes each). */
	readonly topics: readonly Uint8Array[]
	/** Unindexed log data. */
	readonly data: Uint8Array
}

/** Account fields that execution can read. */
export interface HostAccount {
	readonly nonce: bigint
	readonly balance: bigint
	readonly code: Uint8Array
}

/** Host values one execution read, before any change. Keys are lowercase 0x hex. */
export interface HostReads {
	/** Accounts by address. */
	readonly accounts: ReadonlyMap<string, HostAccount>
	/** Storage values by address followed by the 0x-prefixed slot. */
	readonly slots: ReadonlyMap<string, bigint>
	readonly blockHashes: ReadonlyMap<bigint, Uint8Array>
}

/** Final state of one changed account. The caller's balance excludes `prepaidGas`. */
export interface AccountWrite {
	/** Account address (20 bytes). */
	readonly address: Uint8Array
	readonly nonce: bigint
	readonly balance: bigint
	/** New code. Omitted when execution left it alone. */
	readonly code?: Uint8Array
}

/** Final value written to one storage slot during execution. */
export interface StorageWrite {
	/** Contract address (20 bytes). */
	readonly address: Uint8Array
	/** Storage slot (32 bytes). */
	readonly slot: Uint8Array
	/** Value written. */
	readonly value: bigint
}

/** Result of EVM execution with tracing. Extends ExecuteResult with structLogs. */
export interface ExecuteTraceResult extends ExecuteResult {
	/** Step-by-step execution trace entries. */
	readonly structLogs: readonly StructLog[]
}

/** Host callbacks for async EVM execution. */
export interface HostCallbacks {
	/** Called when EVM needs a storage value. Returns 32-byte value. */
	readonly onStorageRead?: (address: Uint8Array, slot: Uint8Array) => Effect.Effect<Uint8Array, WasmExecutionError>
	/** Called when EVM needs an account. Absent accounts read as empty. */
	readonly onAccountRead?: (address: Uint8Array) => Effect.Effect<HostAccount, WasmExecutionError>
	/** Called when EVM needs an account balance and `onAccountRead` is absent. Returns 32-byte value. */
	readonly onBalanceRead?: (address: Uint8Array) => Effect.Effect<Uint8Array, WasmExecutionError>
	/** Called for BLOCKHASH within the previous 256 blocks. Returns the 32-byte hash. */
	readonly onBlockHash?: (blockNumber: bigint) => Effect.Effect<Uint8Array, WasmExecutionError>
}

// ---------------------------------------------------------------------------
// Service definition
// ---------------------------------------------------------------------------

/** Shape of the EvmWasm service — execute EVM bytecode. */
export interface EvmWasmShape {
	/** Synchronous execution — all state must be pre-loaded. */
	readonly execute: (params: ExecuteParams) => Effect.Effect<ExecuteResult, WasmExecutionError>
	/** Async execution — yields on SLOAD/BALANCE and calls host callbacks. */
	readonly executeAsync: (
		params: ExecuteParams,
		callbacks: HostCallbacks,
	) => Effect.Effect<ExecuteResult, WasmExecutionError>
	/** Async execution with tracing — collects structLog entries during execution. */
	readonly executeWithTrace: (
		params: ExecuteParams,
		callbacks: HostCallbacks,
	) => Effect.Effect<ExecuteTraceResult, WasmExecutionError>
}

/** Service tag for the EVM WASM integration. */
export class EvmWasmService extends Context.Tag("EvmWasm")<EvmWasmService, EvmWasmShape>() {}

// ---------------------------------------------------------------------------
// Guillotine WASM exports interface
// ---------------------------------------------------------------------------

/** Minimal WASM memory interface (avoids dependency on DOM lib types). */
interface WasmMemoryLike {
	readonly buffer: ArrayBuffer
}

/** Exported functions from the guillotine-mini WASM module. */
interface GuillotineExports {
	readonly memory: WasmMemoryLike
	readonly evm_create: (hardfork_ptr: number, hardfork_len: number, log_level: number) => number
	readonly evm_destroy: (handle: number) => void
	readonly evm_set_bytecode: (handle: number, ptr: number, len: number) => number
	readonly evm_set_execution_context: (
		handle: number,
		gas: bigint,
		caller_ptr: number,
		address_ptr: number,
		value_ptr: number,
		calldata_ptr: number,
		calldata_len: number,
	) => number
	readonly evm_execute: (handle: number) => number
	readonly evm_is_success: (handle: number) => number
	readonly evm_get_output_len: (handle: number) => number
	readonly evm_get_output: (handle: number, buffer_ptr: number, len: number) => number
	readonly evm_get_gas_used: (handle: number) => bigint
	readonly evm_call_ffi: (handle: number, request_ptr: number) => number
	readonly evm_continue_ffi: (
		handle: number,
		continue_type: number,
		data_ptr: number,
		data_len: number,
		request_ptr: number,
	) => number
	readonly evm_enable_storage_injector: (handle: number) => number
	readonly evm_set_storage: (handle: number, addr_ptr: number, slot_ptr: number, value_ptr: number) => number
	readonly evm_set_balance: (handle: number, addr_ptr: number, balance_ptr: number) => number
}

// ---------------------------------------------------------------------------
// AsyncRequest layout — offsets into the WASM memory struct
// ---------------------------------------------------------------------------

/** output_type at byte 0: 0=result, 1=need_storage, 2=need_balance */
const ASYNC_OUTPUT_TYPE_OFFSET = 0
/** address at byte 1: 20-byte address */
const ASYNC_ADDRESS_OFFSET = 1
/** slot at byte 21: 32-byte storage slot */
const ASYNC_SLOT_OFFSET = 21
/** Total size of AsyncRequest struct */
const ASYNC_REQUEST_SIZE = 16441

/** Scratch region base offset in WASM memory (above module data). */
const SCRATCH_BASE = 1048576 // 1 MB

// ---------------------------------------------------------------------------
// WASM memory helpers
// ---------------------------------------------------------------------------

/** Write bytes into WASM linear memory at a given offset. */
const writeToWasm = (memory: WasmMemoryLike, data: Uint8Array, offset: number): void => {
	new Uint8Array(memory.buffer).set(data, offset)
}

/** Read bytes from WASM linear memory. Returns a copy. */
const readFromWasm = (memory: WasmMemoryLike, offset: number, length: number): Uint8Array => {
	return new Uint8Array(memory.buffer.slice(offset, offset + length))
}

// ---------------------------------------------------------------------------
// EvmWasmLive — real WASM integration with acquireRelease lifecycle
// ---------------------------------------------------------------------------

/**
 * Live layer that loads guillotine-mini WASM and creates an EVM instance.
 * Resources are released when the scope closes (evm_destroy).
 *
 * @param wasmPath - Path to guillotine_mini.wasm file.
 * @param hardfork - Hardfork name (default: "cancun").
 */
/* v8 ignore start -- WASM FFI boundary requires real binary */
export const EvmWasmLive = (
	wasmPath = "wasm/guillotine_mini.wasm",
	hardfork = "cancun",
): Layer.Layer<EvmWasmService, WasmLoadError, never> =>
	Layer.scoped(EvmWasmService, makeEvmWasmLive(wasmPath, hardfork))

const makeEvmWasmLive = (wasmPath: string, hardfork: string): Effect.Effect<EvmWasmShape, WasmLoadError, Scope.Scope> =>
	Effect.gen(function* () {
		// Load WASM binary from disk
		const wasmBinary = yield* Effect.tryPromise({
			try: async () => {
				const { readFile } = await import("node:fs/promises")
				const buf = await readFile(wasmPath)
				return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
			},
			catch: (e) => new WasmLoadError({ message: `Failed to read WASM file: ${wasmPath}`, cause: e }),
		})

		// Instantiate WASM module with env imports
		const wasmImports = {
			env: {
				js_opcode_callback: (_opcode: number, _frame_ptr: number) => 0,
				js_precompile_callback: (
					_addr: number,
					_input: number,
					_inputLen: number,
					_gas: bigint,
					_outLen: number,
					_outPtr: number,
					_gasUsed: number,
				) => 0,
			},
		}

		// Use globalThis to access WebAssembly (available in Node.js/Bun but not in ES2022 lib types)
		const WA = globalThis as unknown as {
			WebAssembly: {
				instantiate: (
					bytes: ArrayBuffer | Uint8Array,
					imports: Record<string, Record<string, unknown>>,
				) => Promise<{ instance: { exports: Record<string, unknown> } }>
			}
		}

		const wasmResult = yield* Effect.tryPromise({
			try: () => WA.WebAssembly.instantiate(wasmBinary, wasmImports),
			catch: (e) => new WasmLoadError({ message: "Failed to instantiate WASM module", cause: e }),
		})

		const exports = wasmResult.instance.exports as unknown as GuillotineExports
		const memory = exports.memory

		// Create EVM instance
		const hardforkBytes = new Uint8Array(Array.from(hardfork).map((c) => c.charCodeAt(0)))
		const hardforkPtr = SCRATCH_BASE
		writeToWasm(memory, hardforkBytes, hardforkPtr)

		const handle = exports.evm_create(hardforkPtr, hardforkBytes.length, 0)
		if (!handle) {
			return yield* Effect.fail(new WasmLoadError({ message: "evm_create returned null handle" }))
		}

		// Register cleanup finalizer
		yield* Effect.addFinalizer(() => Effect.sync(() => exports.evm_destroy(handle)))

		// Bump allocator state for scratch memory
		let scratchOffset = SCRATCH_BASE + 256 // Leave room for hardfork string

		const alloc = (size: number): number => {
			const ptr = scratchOffset
			scratchOffset = (scratchOffset + size + 7) & ~7 // 8-byte align
			return ptr
		}

		const resetScratch = (): void => {
			scratchOffset = SCRATCH_BASE + 256
		}

		// Build service implementation
		const execute = (params: ExecuteParams): Effect.Effect<ExecuteResult, WasmExecutionError> =>
			Effect.gen(function* () {
				resetScratch()

				// Set bytecode
				const bytecode = params.bytecode ?? new Uint8Array(0)
				const bcPtr = alloc(bytecode.length)
				writeToWasm(memory, bytecode, bcPtr)
				if (!exports.evm_set_bytecode(handle, bcPtr, bytecode.length)) {
					return yield* Effect.fail(new WasmExecutionError({ message: "evm_set_bytecode failed" }))
				}

				// Set execution context
				const gas = params.gas ?? 10_000_000n
				const callerPtr = alloc(20)
				writeToWasm(memory, params.caller ?? new Uint8Array(20), callerPtr)
				const addressPtr = alloc(20)
				writeToWasm(memory, params.address ?? new Uint8Array(20), addressPtr)
				const valuePtr = alloc(32)
				writeToWasm(memory, params.value ?? new Uint8Array(32), valuePtr)
				const calldataPtr = alloc(params.calldata?.length ?? 0)
				if (params.calldata) writeToWasm(memory, params.calldata, calldataPtr)

				if (
					!exports.evm_set_execution_context(
						handle,
						gas,
						callerPtr,
						addressPtr,
						valuePtr,
						calldataPtr,
						params.calldata?.length ?? 0,
					)
				) {
					return yield* Effect.fail(new WasmExecutionError({ message: "evm_set_execution_context failed" }))
				}

				// Execute
				exports.evm_execute(handle)
				const success = !!exports.evm_is_success(handle)
				const gasUsed = exports.evm_get_gas_used(handle)

				// Read output
				const outputLen = exports.evm_get_output_len(handle)
				if (outputLen > 0) {
					const outputPtr = alloc(outputLen)
					exports.evm_get_output(handle, outputPtr, outputLen)
					return { success, output: readFromWasm(memory, outputPtr, outputLen), gasUsed }
				}

				return { success, output: new Uint8Array(0), gasUsed }
			})

		const executeAsync = (
			params: ExecuteParams,
			callbacks: HostCallbacks,
		): Effect.Effect<ExecuteResult, WasmExecutionError> =>
			Effect.gen(function* () {
				resetScratch()

				// Enable storage injector for async protocol
				exports.evm_enable_storage_injector(handle)

				// Set bytecode
				const bytecode = params.bytecode ?? new Uint8Array(0)
				const bcPtr = alloc(bytecode.length)
				writeToWasm(memory, bytecode, bcPtr)
				if (!exports.evm_set_bytecode(handle, bcPtr, bytecode.length)) {
					return yield* Effect.fail(new WasmExecutionError({ message: "evm_set_bytecode failed" }))
				}

				// Set execution context
				const gas = params.gas ?? 10_000_000n
				const callerPtr = alloc(20)
				writeToWasm(memory, params.caller ?? new Uint8Array(20), callerPtr)
				const addressPtr = alloc(20)
				writeToWasm(memory, params.address ?? new Uint8Array(20), addressPtr)
				const valuePtr = alloc(32)
				writeToWasm(memory, params.value ?? new Uint8Array(32), valuePtr)
				const calldataPtr = alloc(params.calldata?.length ?? 0)
				if (params.calldata) writeToWasm(memory, params.calldata, calldataPtr)

				if (
					!exports.evm_set_execution_context(
						handle,
						gas,
						callerPtr,
						addressPtr,
						valuePtr,
						calldataPtr,
						params.calldata?.length ?? 0,
					)
				) {
					return yield* Effect.fail(new WasmExecutionError({ message: "evm_set_execution_context failed" }))
				}

				// Start async execution
				const requestPtr = alloc(ASYNC_REQUEST_SIZE)
				exports.evm_call_ffi(handle, requestPtr)

				// Async loop: yield on NeedStorage/NeedBalance, resume with data
				for (;;) {
					const outputByte = readFromWasm(memory, requestPtr + ASYNC_OUTPUT_TYPE_OFFSET, 1)
					const outputType = outputByte[0] ?? 0

					if (outputType === 0) {
						// Result — execution complete
						const success = !!exports.evm_is_success(handle)
						const gasUsed = exports.evm_get_gas_used(handle)
						const outputLen = exports.evm_get_output_len(handle)
						if (outputLen > 0) {
							const outPtr = alloc(outputLen)
							exports.evm_get_output(handle, outPtr, outputLen)
							return { success, output: readFromWasm(memory, outPtr, outputLen), gasUsed }
						}
						return { success, output: new Uint8Array(0), gasUsed }
					}

					if (outputType === 1 && callbacks.onStorageRead) {
						// NeedStorage — provide storage value
						const address = readFromWasm(memory, requestPtr + ASYNC_ADDRESS_OFFSET, 20)
						const slot = readFromWasm(memory, requestPtr + ASYNC_SLOT_OFFSET, 32)
						const storageValue = yield* callbacks.onStorageRead(address, slot)

						// Pack response: address (20) + slot (32) + value (32) = 84 bytes
						const responseData = new Uint8Array(84)
						responseData.set(address, 0)
						responseData.set(slot, 20)
						responseData.set(storageValue, 52)
						const dataPtr = alloc(84)
						writeToWasm(memory, responseData, dataPtr)

						exports.evm_continue_ffi(handle, 1, dataPtr, 84, requestPtr)
					} else if (outputType === 2 && callbacks.onBalanceRead) {
						// NeedBalance — provide balance
						const address = readFromWasm(memory, requestPtr + ASYNC_ADDRESS_OFFSET, 20)
						const balance = yield* callbacks.onBalanceRead(address)

						// Pack response: address (20) + balance (32) = 52 bytes
						const responseData = new Uint8Array(52)
						responseData.set(address, 0)
						responseData.set(balance, 20)
						const dataPtr = alloc(52)
						writeToWasm(memory, responseData, dataPtr)

						exports.evm_continue_ffi(handle, 2, dataPtr, 52, requestPtr)
					} else {
						return yield* Effect.fail(
							new WasmExecutionError({
								message: `Unexpected async output type: ${outputType}`,
							}),
						)
					}
				}
			})

		// Stub tracing: real WASM tracing via js_opcode_callback is future work.
		// For now, execute normally and return empty structLogs.
		const executeWithTrace = (
			params: ExecuteParams,
			callbacks: HostCallbacks,
		): Effect.Effect<ExecuteTraceResult, WasmExecutionError> =>
			executeAsync(params, callbacks).pipe(Effect.map((r) => ({ ...r, structLogs: [] })))

		return { execute, executeAsync, executeWithTrace } satisfies EvmWasmShape
	})
/* v8 ignore stop */

// ---------------------------------------------------------------------------
// Mini EVM interpreter — pure TypeScript test double
// ---------------------------------------------------------------------------

/** Convert a bigint to a 20-byte big-endian address. */
const bigintToAddress = (n: bigint): Uint8Array => {
	const bytes = new Uint8Array(20)
	let val = n < 0n ? 0n : n
	for (let i = 19; i >= 0; i--) {
		bytes[i] = Number(val & 0xffn)
		val >>= 8n
	}
	return bytes
}

/** Format a bigint as a 64-char zero-padded hex string (no 0x prefix). */
const formatStackEntry = (n: bigint): string => n.toString(16).padStart(64, "0")

const copyGas = (size: bigint) => 3n + 3n * ((size + 31n) / 32n)

type TouchMemory = (offset: bigint, size: bigint) => void

/** External sources zero-fill missing bytes. MCOPY reads the pre-move memory even on overlap. */
const copyToMemory = (
	stack: bigint[],
	memory: Uint8Array,
	source: Uint8Array | undefined,
	name: string,
	touchMemory: TouchMemory,
): bigint | string => {
	const destOffset = stack.pop()
	const offset = stack.pop()
	const size = stack.pop()
	if (destOffset === undefined || offset === undefined || size === undefined) {
		return `${name}: stack underflow`
	}
	if (size === 0n) return copyGas(size)
	if (destOffset + size > BigInt(memory.length) || (source === memory && offset + size > BigInt(memory.length))) {
		return `${name}: memory out of range`
	}
	touchMemory(destOffset, size)
	const dest = Number(destOffset)
	const length = Number(size)
	if (source === memory) {
		// copyWithin has memmove semantics. A preliminary fill would destroy overlapping input.
		touchMemory(offset, size)
		memory.copyWithin(dest, Number(offset), Number(offset + size))
		return copyGas(size)
	}
	memory.fill(0, dest, dest + length)
	if (source && offset < BigInt(source.length)) {
		const start = Number(offset)
		memory.set(source.subarray(start, start + length), dest)
	}
	return copyGas(size)
}

// Both the interpreter and trace charge the topic-dependent base plus emitted data.
const logGasCost = (opcode: number, size: bigint): bigint => (OPCODE_GAS_COSTS[opcode] ?? 0n) + 8n * size

/**
 * LOG0..LOG4: pop offset, size and `topicCount` topics; append a log with a copy of
 * memory[offset..offset+size). Returns the gas charged, or an error message for
 * underflow or out-of-range memory.
 */
const emitLog = (
	opcode: number,
	stack: bigint[],
	memory: Uint8Array,
	logs: ExecutionLog[],
	address: Uint8Array | undefined,
	touchMemory: TouchMemory,
): bigint | string => {
	const topicCount = opcode - 0xa0
	const offset = stack.pop()
	const size = stack.pop()
	if (offset === undefined || size === undefined || stack.length < topicCount) {
		return `LOG${topicCount}: stack underflow`
	}
	if (size > 0n && offset + size > BigInt(memory.length)) {
		return `LOG${topicCount}: memory out of range`
	}
	touchMemory(offset, size)
	const topics = stack
		.splice(stack.length - topicCount, topicCount)
		.reverse()
		.map(bigintToBytes32)
	const data = size === 0n ? new Uint8Array(0) : memory.slice(Number(offset), Number(offset + size))
	logs.push({ address: address ?? new Uint8Array(20), topics, data })
	return logGasCost(opcode, size)
}

/** Spread into a success result to omit the logs field when no event was emitted. */
const logsOf = (logs: readonly ExecutionLog[]): { readonly logs?: readonly ExecutionLog[] } =>
	logs.length === 0 ? {} : { logs }

/** Spread into a success result so storageWrites appears only when a slot was written. */
const storageWritesOf = (
	storage: ReadonlyMap<bigint, bigint>,
	address: Uint8Array | undefined,
): { readonly storageWrites?: readonly StorageWrite[] } =>
	storage.size === 0
		? {}
		: {
				storageWrites: [...storage].map(([slot, value]) => ({
					address: address ?? new Uint8Array(20),
					slot: bigintToBytes32(slot),
					value,
				})),
			}

/** 2^256, for wrapping arithmetic. */
const WORD = 1n << 256n

/**
 * Collect valid JUMPDEST bytecode offsets, skipping PUSH1..PUSH32 immediate bytes
 * per EVM Yellow Paper jumpdest analysis.
 */
export const collectValidJumpDests = (bytecode: Uint8Array): Set<number> => {
	const dests = new Set<number>()
	for (let i = 0; i < bytecode.length; i++) {
		const op = bytecode[i]
		if (op === 0x5b) {
			dests.add(i)
		} else if (op !== undefined && op >= 0x60 && op <= 0x7f) {
			i += op - 0x5f
		}
	}
	return dests
}

/** A load past the available input is right-padded with zeros. */
const readWord = (data: Uint8Array | undefined, offset: bigint): bigint => {
	if (!data || offset >= BigInt(data.length)) return 0n
	const start = Number(offset)
	const bytes = data.subarray(start, start + 32)
	return bytesToBigint(bytes) << BigInt((32 - bytes.length) * 8)
}

// Reduce after each multiplication. Even a full-width exponent needs at most 256 rounds.
const expWord = (base: bigint, exponent: bigint): bigint => {
	let result = 1n
	let factor = base
	for (let bits = exponent; bits > 0n; bits >>= 1n) {
		if ((bits & 1n) !== 0n) result = (result * factor) % WORD
		factor = (factor * factor) % WORD
	}
	return result
}

// EIP-160 counts significant bytes, independent of the PUSH width.
const exponentBytes = (value: bigint) => (value === 0n ? 0n : BigInt(Math.ceil(value.toString(16).length / 2)))

// The first operand is the top of the stack, including for SUB and comparisons.
const binaryOps: Partial<Record<number, (a: bigint, b: bigint) => bigint>> = {
	1: (a, b) => (a + b) % WORD,
	2: (a, b) => (a * b) % WORD,
	3: (a, b) => BigInt.asUintN(256, a - b),
	4: (a, b) => (b === 0n ? 0n : a / b),
	// BigInt division truncates toward zero. Converting back to an unsigned
	// word also handles the minimum signed value divided by -1.
	5: (a, b) => (b === 0n ? 0n : BigInt.asUintN(256, BigInt.asIntN(256, a) / BigInt.asIntN(256, b))),
	6: (a, b) => (b === 0n ? 0n : a % b),
	7: (a, b) => (b === 0n ? 0n : BigInt.asUintN(256, BigInt.asIntN(256, a) % BigInt.asIntN(256, b))),
	10: expWord,
	// SIGNEXTEND counts from the low end. Convert only a bounded byte index.
	11: (index, value) => (index >= 31n ? value : BigInt.asUintN(256, BigInt.asIntN(8 * (Number(index) + 1), value))),
	16: (a, b) => BigInt(a < b),
	17: (a, b) => BigInt(a > b),
	18: (a, b) => BigInt(BigInt.asIntN(256, a) < BigInt.asIntN(256, b)),
	19: (a, b) => BigInt(BigInt.asIntN(256, a) > BigInt.asIntN(256, b)),
	20: (a, b) => BigInt(a === b),
	22: (a, b) => a & b,
	23: (a, b) => a | b,
	24: (a, b) => a ^ b,
	// BYTE starts at the most significant byte. Shift operands are full words.
	26: (index, value) => (index >= 32n ? 0n : (value >> ((31n - index) * 8n)) & 0xffn),
	27: (shift, value) => (shift >= 256n ? 0n : BigInt.asUintN(256, value << shift)),
	28: (shift, value) => (shift >= 256n ? 0n : value >> shift),
	// At 255 bits and beyond only copies of the sign bit remain.
	29: (shift, value) => BigInt.asUintN(256, BigInt.asIntN(256, value) >> (shift >= 255n ? 255n : shift)),
}

// Instructions that push one word from the block or transaction. PREVRANDAO matches the
// zero mixHash of devnet headers. No transaction carries blobs, so every BLOBHASH index
// is out of range and the blob base fee stays at its one-wei minimum.
const environmentReads: Partial<Record<number, (params: ExecuteParams) => bigint>> = {
	58: (params) => params.gasPrice ?? 0n,
	65: (params) => (params.block ? bytesToBigint(params.block.coinbase) : 0n),
	66: (params) => params.block?.timestamp ?? 0n,
	67: (params) => params.block?.number ?? 0n,
	68: () => 0n,
	69: (params) => params.block?.gasLimit ?? 0n,
	70: (params) => params.block?.chainId ?? 0n,
	72: (params) => params.block?.baseFee ?? 0n,
	74: () => 1n,
}

/** Execute the supported devnet subset. When requested, trace the same execution
 * before each instruction, with unchanged gas and state semantics. */
const runMiniEvm = (
	params: ExecuteParams,
	callbacks?: HostCallbacks,
	steps?: StructLog[],
): Effect.Effect<ExecuteResult, WasmExecutionError> =>
	Effect.gen(function* () {
		const { bytecode = new Uint8Array(0) } = params
		const stack: bigint[] = []
		const memory = new Uint8Array(4096)
		// Logical extent is independent of buffer capacity. Zero-filled reads count too.
		let gasUsed = 0n
		let activeWords = 0n
		let memoryGas = 0n
		const touchMemory: TouchMemory = (offset, size) => {
			if (size === 0n) return
			const words = (offset + size + 31n) / 32n
			if (words <= activeWords) return
			// The quadratic term rounds down before subtraction. MCOPY can
			// extend both ranges, so charge only the increase on each touch.
			const total = 3n * words + (words * words) / 512n
			const delta = total - memoryGas
			activeWords = words
			memoryGas = total
			gasUsed += delta
			const step = steps?.at(-1)
			if (steps && step) steps[steps.length - 1] = { ...step, gasCost: step.gasCost + delta }
		}
		// Slot → value written by SSTORE during this execution
		const storage = new Map<bigint, bigint>()
		// The devnet runs one top-level frame per transaction. EIP-1153 slots
		// are local to this run and never enter the persistent write set.
		let transient: Map<bigint, bigint> | undefined
		const logs: ExecutionLog[] = []
		const validJumpDests = collectValidJumpDests(bytecode)
		const gasLimit = params.gas ?? 10_000_000n
		let pc = 0

		while (pc < bytecode.length) {
			const opcode = bytecode[pc]

			if (opcode === undefined) break

			const name = OPCODE_NAMES[opcode] ?? `UNKNOWN(0x${opcode.toString(16)})`
			let gasCost = OPCODE_GAS_COSTS[opcode] ?? 0n
			if (opcode === 0x0a) gasCost += 50n * exponentBytes(stack.at(-2) ?? 0n)
			if (opcode === 0x20) gasCost += 6n * (((stack.at(-2) ?? 0n) + 31n) / 32n)
			if (steps) {
				let cost = gasCost
				if (opcode >= 0xa0 && opcode <= 0xa4) cost = logGasCost(opcode, stack.at(-2) ?? 0n)
				if (opcode === 0x37 || opcode === 0x39 || opcode === 0x5e) cost = copyGas(stack.at(-3) ?? 0n)
				steps.push({
					pc,
					op: name,
					gas: gasLimit - gasUsed,
					gasCost: cost,
					depth: 1,
					stack: stack.map(formatStackEntry),
					memory: [],
					storage: {},
				})
			}

			switch (opcode) {
				case 0x00: {
					// STOP
					return {
						success: true,
						output: new Uint8Array(0),
						gasUsed,
						...storageWritesOf(storage, params.address),
						...logsOf(logs),
					}
				}

				case 0x08: // ADDMOD
				case 0x09: {
					// MULMOD. Reduce the full sum or product before truncating to a word.
					const a = stack.pop()
					const b = stack.pop()
					const modulus = stack.pop()
					if (a === undefined || b === undefined || modulus === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack underflow` }))
					}
					stack.push(modulus === 0n ? 0n : (opcode === 0x08 ? a + b : a * b) % modulus)
					pc++
					gasUsed += gasCost
					break
				}

				case 0x20: {
					// KECCAK256. An empty slice does not access memory, even at a maximal offset.
					const offset = stack.pop()
					const size = stack.pop()
					if (offset === undefined || size === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack underflow` }))
					}
					if (size !== 0n && offset + size > BigInt(memory.length)) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: memory out of range` }))
					}
					touchMemory(offset, size)
					const start = size === 0n ? 0 : Number(offset)
					stack.push(bytesToBigint(keccak256(memory.subarray(start, start + Number(size)))))
					pc++
					gasUsed += gasCost
					break
				}

				case 0x30: // ADDRESS
				case 0x32: // ORIGIN
				case 0x33: {
					// CALLER
					// This interpreter runs only the top frame. Nested calls would need a distinct origin.
					const source = opcode === 0x30 ? params.address : params.caller
					if (source && source.length !== 20) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: expected a 20-byte address` }))
					}
					stack.push(source ? bytesToBigint(source) : 0n)
					pc++
					gasUsed += gasCost
					break
				}

				case 0x31: // BALANCE
				case 0x47: {
					// SELFBALANCE
					// Both instructions must see the same in-frame transfer and prepaid gas.
					let address: Uint8Array
					if (opcode === 0x47) {
						address = params.address ?? new Uint8Array(20)
						if (address.length !== 20) {
							return yield* Effect.fail(new WasmExecutionError({ message: "SELFBALANCE: expected a 20-byte address" }))
						}
					} else {
						const addr = stack.pop()
						if (addr === undefined) {
							return yield* Effect.fail(new WasmExecutionError({ message: "BALANCE: stack underflow" }))
						}
						address = bigintToAddress(addr)
					}
					stack.push(callbacks?.onBalanceRead ? bytesToBigint(yield* callbacks.onBalanceRead(address)) : 0n)
					pc++
					gasUsed += gasCost
					break
				}

				case 0x37: // CALLDATACOPY
				case 0x39: // CODECOPY
				case 0x5e: {
					// MCOPY
					const source = opcode === 0x5e ? memory : opcode === 0x37 ? params.calldata : bytecode
					const cost = copyToMemory(stack, memory, source, name, touchMemory)
					if (typeof cost === "string") {
						return yield* Effect.fail(new WasmExecutionError({ message: cost }))
					}
					pc++
					gasUsed += cost
					break
				}

				case 0x51: {
					// MLOAD
					const mloadOffset = stack.pop()
					if (mloadOffset === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "MLOAD: stack underflow" }))
					}
					// A rounded extent that cannot fit in an EVM word is unrepresentable.
					if (mloadOffset + 32n > (1n << 256n) - 32n) {
						return yield* Effect.fail(new WasmExecutionError({ message: "MLOAD: memory out of range" }))
					}
					touchMemory(mloadOffset, 32n)
					stack.push(readWord(memory, mloadOffset))
					pc++
					gasUsed += 3n
					break
				}

				case 0x52: // MSTORE
				case 0x53: {
					// MSTORE8
					const offset = stack.pop()
					const value = stack.pop()
					if (offset === undefined || value === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack underflow` }))
					}
					const width = opcode === 0x53 ? 1n : 32n
					if (offset + width > BigInt(memory.length)) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: memory out of range` }))
					}
					touchMemory(offset, width)
					if (opcode === 0x53) memory[Number(offset)] = Number(value & 0xffn)
					else memory.set(bigintToBytes32(value), Number(offset))
					pc++
					gasUsed += gasCost
					break
				}

				case 0x54: {
					// SLOAD
					const slot = stack.pop()
					if (slot === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "SLOAD: stack underflow" }))
					}
					const slotBytes = bigintToBytes32(slot)
					const written = storage.get(slot)
					if (written !== undefined) {
						stack.push(written)
					} else if (callbacks?.onStorageRead) {
						const storageValue = yield* callbacks.onStorageRead(params.address ?? new Uint8Array(20), slotBytes)
						stack.push(bytesToBigint(storageValue))
					} else {
						stack.push(0n)
					}
					pc++
					gasUsed += 2100n
					break
				}

				case 0x34: {
					stack.push(params.value ? bytesToBigint(params.value) : 0n)
					pc++
					gasUsed += gasCost
					break
				}

				case 0x40: {
					// BLOCKHASH covers the 256 blocks before this one. Anything else reads as zero.
					const requested = stack.pop()
					if (requested === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "BLOCKHASH: stack underflow" }))
					}
					const current = params.block?.number ?? 0n
					const inWindow = requested < current && requested + 256n >= current
					stack.push(inWindow && callbacks?.onBlockHash ? bytesToBigint(yield* callbacks.onBlockHash(requested)) : 0n)
					pc++
					gasUsed += gasCost
					break
				}

				case 0x15:
				case 0x19:
				case 0x35:
				case 0x49:
				case 0x50: {
					const top = stack.pop()
					if (top === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack underflow` }))
					}
					if (opcode === 0x15) stack.push(BigInt(top === 0n))
					if (opcode === 0x19) stack.push(BigInt.asUintN(256, ~top))
					if (opcode === 0x35) stack.push(readWord(params.calldata, top))
					if (opcode === 0x49) stack.push(0n)
					// POP consumes the top without pushing a result.
					pc++
					gasUsed += gasCost
					break
				}

				case 0x36: // CALLDATASIZE
				case 0x38: {
					// CODESIZE
					stack.push(BigInt(opcode === 0x38 ? bytecode.length : (params.calldata?.length ?? 0)))
					pc++
					gasUsed += 2n
					break
				}

				// EIP-211 starts each frame with an empty buffer. The devnet
				// currently has no child calls that could replace it.
				case 0x3d: {
					stack.push(0n)
					pc++
					gasUsed += gasCost
					break
				}

				case 0x3e: {
					const dest = stack.pop()
					const source = stack.pop()
					const size = stack.pop()
					if (dest === undefined || source === undefined || size === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "RETURNDATACOPY: stack underflow" }))
					}
					// Unlike calldata, even an empty read must start in range.
					// The only valid copy is empty, so the destination is unused.
					if (source !== 0n || size !== 0n) {
						return yield* Effect.fail(new WasmExecutionError({ message: "RETURNDATACOPY: return data out of bounds" }))
					}
					pc++
					gasUsed += gasCost
					break
				}

				case 0x55: {
					// SSTORE (flat 20k gas; written slots are reported, not persisted)
					const slot = stack.pop()
					const value = stack.pop()
					if (slot === undefined || value === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "SSTORE: stack underflow" }))
					}
					storage.set(slot, value)
					pc++
					gasUsed += 20000n
					break
				}

				case 0x56:
				case 0x57: {
					const dest = stack.pop()
					const cond = opcode === 0x56 ? 1n : stack.pop()
					if (dest === undefined || cond === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack underflow` }))
					}
					gasUsed += gasCost
					if (cond === 0n) {
						pc++
						break
					}
					if (dest >= BigInt(bytecode.length) || !validJumpDests.has(Number(dest))) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: invalid jump destination` }))
					}
					pc = Number(dest)
					break
				}

				case 0x58: // PC
				case 0x59: {
					// MSIZE
					stack.push(opcode === 0x58 ? BigInt(pc) : activeWords * 32n)
					pc++
					gasUsed += gasCost
					break
				}

				case 0x5a: {
					// GAS observes the budget after paying for this instruction.
					gasUsed += gasCost
					if (gasUsed > gasLimit) return yield* Effect.fail(new WasmExecutionError({ message: "Out of gas" }))
					stack.push(BigInt.asUintN(256, gasLimit - gasUsed))
					pc++
					break
				}

				case 0x5b: {
					// JUMPDEST
					pc++
					gasUsed += 1n
					break
				}

				case 0x5c: {
					// TLOAD
					const slot = stack.pop()
					if (slot === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "TLOAD: stack underflow" }))
					}
					stack.push(transient?.get(slot) ?? 0n)
					pc++
					gasUsed += gasCost
					break
				}

				case 0x5d: {
					// TSTORE
					const slot = stack.pop()
					const value = stack.pop()
					if (slot === undefined || value === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "TSTORE: stack underflow" }))
					}
					if (value === 0n) transient?.delete(slot)
					else {
						transient ??= new Map<bigint, bigint>()
						transient.set(slot, value)
					}
					pc++
					gasUsed += gasCost
					break
				}

				case 0xa0:
				case 0xa1:
				case 0xa2:
				case 0xa3:
				case 0xa4: {
					// LOG0..LOG4 (reported to the caller, not persisted)
					const cost = emitLog(opcode, stack, memory, logs, params.address, touchMemory)
					if (typeof cost === "string") {
						return yield* Effect.fail(new WasmExecutionError({ message: cost }))
					}
					pc++
					gasUsed += cost
					break
				}

				case 0xf3:
				case 0xfd: {
					const offset = stack.pop()
					const size = stack.pop()
					if (offset === undefined || size === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack underflow` }))
					}
					if (size > BigInt(memory.length)) {
						return yield* Effect.fail(new WasmExecutionError({ message: `${name}: output too large` }))
					}
					touchMemory(offset, size)
					// Both halts bypass the gas check at the bottom of the loop.
					if (gasUsed > gasLimit) return yield* Effect.fail(new WasmExecutionError({ message: "Out of gas" }))
					// Unwritten memory reads as zero, including past the end of our buffer.
					const output = new Uint8Array(Number(size))
					if (offset < BigInt(memory.length)) {
						output.set(memory.subarray(Number(offset), Number(offset + size)))
					}
					if (opcode === 0xfd) return { success: false, output, gasUsed }
					return { success: true, output, gasUsed, ...storageWritesOf(storage, params.address), ...logsOf(logs) }
				}

				default: {
					const binary = binaryOps[opcode]
					const read = environmentReads[opcode]
					if (read) {
						// Overrides such as evm_setNextBlockTimestamp accept more than 256 bits.
						stack.push(BigInt.asUintN(256, read(params)))
					} else if (binary) {
						const a = stack.pop()
						const b = stack.pop()
						if (a === undefined || b === undefined) {
							return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack underflow` }))
						}
						stack.push(binary(a, b))
					} else if (opcode >= 0x5f && opcode <= 0x7f) {
						const width = opcode - 0x5f
						if (pc + width >= bytecode.length) {
							return yield* Effect.fail(new WasmExecutionError({ message: `${name}: unexpected end of bytecode` }))
						}
						stack.push(bytesToBigint(bytecode.subarray(pc + 1, pc + 1 + width)))
						pc += width
					} else if (opcode >= 0x80 && opcode <= 0x9f) {
						const depth = (opcode & 0x0f) + 1
						const swap = opcode >= 0x90
						const index = stack.length - depth - (swap ? 1 : 0)
						const value = stack[index]
						const top = stack.at(-1)
						if (value === undefined || top === undefined) {
							return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack underflow` }))
						}
						if (swap) {
							stack[index] = top
							stack[stack.length - 1] = value
						} else {
							stack.push(value)
						}
					} else {
						return yield* Effect.fail(
							new WasmExecutionError({ message: `Unsupported opcode: 0x${opcode.toString(16).padStart(2, "0")}` }),
						)
					}
					pc++
					gasUsed += gasCost
					break
				}
			}

			if (stack.length > 1024) {
				return yield* Effect.fail(new WasmExecutionError({ message: `${name}: stack overflow` }))
			}
			if (gasUsed > gasLimit) {
				return yield* Effect.fail(new WasmExecutionError({ message: "Out of gas" }))
			}
		}

		// Fell off end of bytecode — implicit STOP
		return {
			success: true,
			output: new Uint8Array(0),
			gasUsed,
			...storageWritesOf(storage, params.address),
			...logsOf(logs),
		}
	})

const runMiniEvmWithTrace = (
	params: ExecuteParams,
	callbacks?: HostCallbacks,
): Effect.Effect<ExecuteTraceResult, WasmExecutionError> =>
	Effect.suspend(() => {
		const structLogs: StructLog[] = []
		return runMiniEvm(params, callbacks, structLogs).pipe(Effect.map((result) => ({ ...result, structLogs })))
	})

// ---------------------------------------------------------------------------
// EvmWasmTest — mini interpreter Layer for testing
// ---------------------------------------------------------------------------

/**
 * Test layer using a pure TypeScript mini EVM interpreter.
 * No WASM binary required. Includes Solidity dispatch, storage and logs.
 * The interpreter is partial and does not model full transaction gas.
 */
export const EvmWasmTest: Layer.Layer<EvmWasmService, never, never> = Layer.scoped(
	EvmWasmService,
	Effect.gen(function* () {
		yield* Effect.addFinalizer(() => Effect.void)

		return {
			execute: (params) => runMiniEvm(params),
			executeAsync: (params, callbacks) => runMiniEvm(params, callbacks),
			executeWithTrace: (params, callbacks) => runMiniEvmWithTrace(params, callbacks),
		} satisfies EvmWasmShape
	}),
)

/**
 * Create a test layer that tracks whether cleanup was called.
 * Used for verifying acquireRelease lifecycle semantics.
 */
export const makeEvmWasmTestWithCleanup = (tracker: { cleaned: boolean }): Layer.Layer<EvmWasmService, never, never> =>
	Layer.scoped(
		EvmWasmService,
		Effect.gen(function* () {
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					tracker.cleaned = true
				}),
			)

			return {
				execute: (params) => runMiniEvm(params),
				executeAsync: (params, callbacks) => runMiniEvm(params, callbacks),
				executeWithTrace: (params, callbacks) => runMiniEvmWithTrace(params, callbacks),
			} satisfies EvmWasmShape
		}),
	)
