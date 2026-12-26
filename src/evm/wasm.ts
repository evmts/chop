import { Context, Effect, Layer, type Scope } from "effect"
import { bigintToBytes32, bytesToBigint } from "./conversions.js"
import { WasmExecutionError, WasmLoadError } from "./errors.js"
import { OPCODE_GAS_COSTS, OPCODE_NAMES, type StructLog } from "./trace-types.js"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Parameters for EVM bytecode execution. */
export interface ExecuteParams {
	/** EVM bytecode to execute. */
	readonly bytecode: Uint8Array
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
	/** Called when EVM needs an account balance. Returns 32-byte value. */
	readonly onBalanceRead?: (address: Uint8Array) => Effect.Effect<Uint8Array, WasmExecutionError>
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
				const bcPtr = alloc(params.bytecode.length)
				writeToWasm(memory, params.bytecode, bcPtr)
				if (!exports.evm_set_bytecode(handle, bcPtr, params.bytecode.length)) {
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
				const bcPtr = alloc(params.bytecode.length)
				writeToWasm(memory, params.bytecode, bcPtr)
				if (!exports.evm_set_bytecode(handle, bcPtr, params.bytecode.length)) {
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

const copyCost = (size: bigint) => 3n + 3n * ((size + 31n) / 32n)
const inMemory = (memory: Uint8Array, offset: bigint, size: bigint) =>
	size === 0n || offset + size <= BigInt(memory.length)

/**
 * CODECOPY: pop destOffset, offset, size; copy bytecode[offset..offset+size)
 * into memory, zero-padding past the end of code. Returns the gas charged,
 * or an error message for underflow or out-of-range memory.
 */
const codeCopy = (stack: bigint[], memory: Uint8Array, bytecode: Uint8Array): bigint | string => {
	const destOffset = stack.pop()
	const offset = stack.pop()
	const size = stack.pop()
	if (destOffset === undefined || offset === undefined || size === undefined) {
		return "CODECOPY: stack underflow"
	}
	if (!inMemory(memory, destOffset, size)) {
		return "CODECOPY: memory out of range"
	}
	if (!size) return copyCost(size)
	const dest = Number(destOffset)
	const length = Number(size)
	memory.fill(0, dest, dest + length)
	if (offset < BigInt(bytecode.length)) {
		const start = Number(offset)
		memory.set(bytecode.subarray(start, Math.min(start + length, bytecode.length)), dest)
	}
	return copyCost(size)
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
): bigint | string => {
	const topicCount = opcode - 0xa0
	const offset = stack.pop()
	const size = stack.pop()
	if (offset === undefined || size === undefined || stack.length < topicCount) {
		return `LOG${topicCount}: stack underflow`
	}
	if (!inMemory(memory, offset, size)) {
		return `LOG${topicCount}: memory out of range`
	}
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

/**
 * Minimal EVM interpreter supporting a subset of opcodes.
 * Used as a test double for EvmWasmService when the real WASM binary
 * is not available.
 *
 * Supported opcodes:
 * - 0x00 STOP
 * - 0x01 ADD
 * - 0x31 BALANCE (async only)
 * - 0x36 CALLDATASIZE
 * - 0x39 CODECOPY
 * - 0x51 MLOAD
 * - 0x52 MSTORE
 * - 0x54 SLOAD (async only)
 * - 0x55 SSTORE
 * - 0x57 JUMPI
 * - 0x5b JUMPDEST
 * - 0x60 PUSH1
 * - 0xa0..0xa4 LOG0..LOG4
 * - 0xf3 RETURN
 * - 0xfd REVERT
 */
const runMiniEvm = (
	params: ExecuteParams,
	callbacks?: HostCallbacks,
): Effect.Effect<ExecuteResult, WasmExecutionError> =>
	Effect.gen(function* () {
		const { bytecode } = params
		const stack: bigint[] = []
		const memory = new Uint8Array(4096)
		// Slot → value written by SSTORE during this execution
		const storage = new Map<bigint, bigint>()
		const logs: ExecutionLog[] = []
		const validJumpDests = collectValidJumpDests(bytecode)
		const gasLimit = params.gas ?? 10_000_000n
		let pc = 0
		let gasUsed = 0n

		while (pc < bytecode.length) {
			const opcode = bytecode[pc]

			if (opcode === undefined) break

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

				case 0x31: {
					// BALANCE
					const addr = stack.pop()
					if (addr === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "BALANCE: stack underflow" }))
					}
					const addrBytes = bigintToAddress(addr)
					if (callbacks?.onBalanceRead) {
						const balanceBytes = yield* callbacks.onBalanceRead(addrBytes)
						stack.push(bytesToBigint(balanceBytes))
					} else {
						stack.push(0n)
					}
					pc++
					gasUsed += 100n
					break
				}

				case 0x39: {
					// CODECOPY
					const cost = codeCopy(stack, memory, bytecode)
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
					if (!inMemory(memory, mloadOffset, 32n)) {
						return yield* Effect.fail(new WasmExecutionError({ message: "MLOAD: memory out of range" }))
					}
					const off = Number(mloadOffset)
					const word = new Uint8Array(memory.buffer.slice(off, off + 32))
					stack.push(bytesToBigint(word))
					pc++
					gasUsed += 3n
					break
				}

				case 0x52: {
					// MSTORE
					const mstoreOffset = stack.pop()
					const mstoreValue = stack.pop()
					if (mstoreOffset === undefined || mstoreValue === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "MSTORE: stack underflow" }))
					}
					if (!inMemory(memory, mstoreOffset, 32n)) {
						return yield* Effect.fail(new WasmExecutionError({ message: "MSTORE: memory out of range" }))
					}
					const valueBytes = bigintToBytes32(mstoreValue)
					memory.set(valueBytes, Number(mstoreOffset))
					pc++
					gasUsed += 3n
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

				case 0x01: {
					// ADD
					const a = stack.pop()
					const b = stack.pop()
					if (a === undefined || b === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "ADD: stack underflow" }))
					}
					stack.push((a + b) % WORD)
					pc++
					gasUsed += 3n
					break
				}

				case 0x36: {
					// CALLDATASIZE
					stack.push(BigInt(params.calldata?.length ?? 0))
					pc++
					gasUsed += 2n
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

				case 0x57: {
					// JUMPI
					const dest = stack.pop()
					const cond = stack.pop()
					if (dest === undefined || cond === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "JUMPI: stack underflow" }))
					}
					gasUsed += 10n
					if (cond === 0n) {
						pc++
						break
					}
					if (dest >= BigInt(bytecode.length) || !validJumpDests.has(Number(dest))) {
						return yield* Effect.fail(new WasmExecutionError({ message: "JUMPI: invalid jump destination" }))
					}
					pc = Number(dest)
					break
				}

				case 0x5b: {
					// JUMPDEST
					pc++
					gasUsed += 1n
					break
				}

				case 0x60: {
					// PUSH1
					pc++
					const val = bytecode[pc]
					if (val === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "PUSH1: unexpected end of bytecode" }))
					}
					stack.push(BigInt(val))
					pc++
					gasUsed += 3n
					break
				}

				case 0xa0:
				case 0xa1:
				case 0xa2:
				case 0xa3:
				case 0xa4: {
					// LOG0..LOG4 (reported to the caller, not persisted)
					const cost = emitLog(opcode, stack, memory, logs, params.address)
					if (typeof cost === "string") {
						return yield* Effect.fail(new WasmExecutionError({ message: cost }))
					}
					pc++
					gasUsed += cost
					break
				}

				case 0xf3: {
					// RETURN
					const retOffset = stack.pop()
					const retSize = stack.pop()
					if (retOffset === undefined || retSize === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "RETURN: stack underflow" }))
					}
					if (!inMemory(memory, retOffset, retSize)) {
						return yield* Effect.fail(new WasmExecutionError({ message: "RETURN: memory out of range" }))
					}
					const start = Number(retOffset)
					const end = start + Number(retSize)
					const output = new Uint8Array(memory.buffer.slice(start, end))
					return { success: true, output, gasUsed, ...storageWritesOf(storage, params.address), ...logsOf(logs) }
				}

				case 0xfd: {
					// REVERT — same as RETURN but success=false
					const revOffset = stack.pop()
					const revSize = stack.pop()
					if (revOffset === undefined || revSize === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "REVERT: stack underflow" }))
					}
					if (!inMemory(memory, revOffset, revSize)) {
						return yield* Effect.fail(new WasmExecutionError({ message: "REVERT: memory out of range" }))
					}
					const revStart = Number(revOffset)
					const revEnd = revStart + Number(revSize)
					const revOutput = new Uint8Array(memory.buffer.slice(revStart, revEnd))
					return { success: false, output: revOutput, gasUsed }
				}

				default:
					return yield* Effect.fail(
						new WasmExecutionError({ message: `Unsupported opcode: 0x${opcode.toString(16).padStart(2, "0")}` }),
					)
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

// ---------------------------------------------------------------------------
// Mini EVM interpreter with tracing — collects StructLog entries
// ---------------------------------------------------------------------------

/**
 * Same as runMiniEvm but records a StructLog entry before each opcode.
 * Used to implement executeWithTrace in the test double.
 */
const runMiniEvmWithTrace = (
	params: ExecuteParams,
	callbacks?: HostCallbacks,
): Effect.Effect<ExecuteTraceResult, WasmExecutionError> =>
	Effect.gen(function* () {
		const { bytecode } = params
		const stack: bigint[] = []
		const memory = new Uint8Array(4096)
		// Slot → value written by SSTORE during this execution
		const storage = new Map<bigint, bigint>()
		const logs: ExecutionLog[] = []
		const validJumpDests = collectValidJumpDests(bytecode)
		const structLogs: StructLog[] = []
		let pc = 0
		let gasUsed = 0n
		const gasLimit = params.gas ?? 10_000_000n

		/** Snapshot the current stack as 64-char padded hex strings. */
		const snapshotStack = (): readonly string[] => stack.map(formatStackEntry)

		/** Record a StructLog entry for the current opcode before executing it. */
		const recordLog = (opcode: number): void => {
			// LOG pops the offset first, then the size.
			const gasCost =
				opcode === 0x39
					? copyCost(stack.at(-3) ?? 0n)
					: opcode >= 0xa0 && opcode <= 0xa4
						? logGasCost(opcode, stack.at(-2) ?? 0n)
						: (OPCODE_GAS_COSTS[opcode] ?? 0n)
			structLogs.push({
				pc,
				op: OPCODE_NAMES[opcode] ?? `UNKNOWN(0x${opcode.toString(16)})`,
				gas: gasLimit - gasUsed,
				gasCost,
				depth: 1,
				stack: snapshotStack(),
				memory: [],
				storage: {},
			})
		}

		while (pc < bytecode.length) {
			const opcode = bytecode[pc]

			if (opcode === undefined) break

			// Record trace entry BEFORE executing the opcode
			recordLog(opcode)

			switch (opcode) {
				case 0x00: {
					// STOP
					return {
						success: true,
						output: new Uint8Array(0),
						gasUsed,
						structLogs,
						...storageWritesOf(storage, params.address),
						...logsOf(logs),
					}
				}

				case 0x31: {
					// BALANCE
					const addr = stack.pop()
					if (addr === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "BALANCE: stack underflow" }))
					}
					const addrBytes = bigintToAddress(addr)
					if (callbacks?.onBalanceRead) {
						const balanceBytes = yield* callbacks.onBalanceRead(addrBytes)
						stack.push(bytesToBigint(balanceBytes))
					} else {
						stack.push(0n)
					}
					pc++
					gasUsed += 100n
					break
				}

				case 0x39: {
					// CODECOPY
					const cost = codeCopy(stack, memory, bytecode)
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
					if (!inMemory(memory, mloadOffset, 32n)) {
						return yield* Effect.fail(new WasmExecutionError({ message: "MLOAD: memory out of range" }))
					}
					const off = Number(mloadOffset)
					const word = new Uint8Array(memory.buffer.slice(off, off + 32))
					stack.push(bytesToBigint(word))
					pc++
					gasUsed += 3n
					break
				}

				case 0x52: {
					// MSTORE
					const mstoreOffset = stack.pop()
					const mstoreValue = stack.pop()
					if (mstoreOffset === undefined || mstoreValue === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "MSTORE: stack underflow" }))
					}
					if (!inMemory(memory, mstoreOffset, 32n)) {
						return yield* Effect.fail(new WasmExecutionError({ message: "MSTORE: memory out of range" }))
					}
					const valueBytes = bigintToBytes32(mstoreValue)
					memory.set(valueBytes, Number(mstoreOffset))
					pc++
					gasUsed += 3n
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

				case 0x01: {
					// ADD
					const a = stack.pop()
					const b = stack.pop()
					if (a === undefined || b === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "ADD: stack underflow" }))
					}
					stack.push((a + b) % WORD)
					pc++
					gasUsed += 3n
					break
				}

				case 0x36: {
					// CALLDATASIZE
					stack.push(BigInt(params.calldata?.length ?? 0))
					pc++
					gasUsed += 2n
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

				case 0x57: {
					// JUMPI
					const dest = stack.pop()
					const cond = stack.pop()
					if (dest === undefined || cond === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "JUMPI: stack underflow" }))
					}
					gasUsed += 10n
					if (cond === 0n) {
						pc++
						break
					}
					if (dest >= BigInt(bytecode.length) || !validJumpDests.has(Number(dest))) {
						return yield* Effect.fail(new WasmExecutionError({ message: "JUMPI: invalid jump destination" }))
					}
					pc = Number(dest)
					break
				}

				case 0x5b: {
					// JUMPDEST
					pc++
					gasUsed += 1n
					break
				}

				case 0x60: {
					// PUSH1
					pc++
					const val = bytecode[pc]
					if (val === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "PUSH1: unexpected end of bytecode" }))
					}
					stack.push(BigInt(val))
					pc++
					gasUsed += 3n
					break
				}

				case 0xa0:
				case 0xa1:
				case 0xa2:
				case 0xa3:
				case 0xa4: {
					// LOG0..LOG4 (reported to the caller, not persisted)
					const cost = emitLog(opcode, stack, memory, logs, params.address)
					if (typeof cost === "string") {
						return yield* Effect.fail(new WasmExecutionError({ message: cost }))
					}
					pc++
					gasUsed += cost
					break
				}

				case 0xf3: {
					// RETURN
					const retOffset = stack.pop()
					const retSize = stack.pop()
					if (retOffset === undefined || retSize === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "RETURN: stack underflow" }))
					}
					if (!inMemory(memory, retOffset, retSize)) {
						return yield* Effect.fail(new WasmExecutionError({ message: "RETURN: memory out of range" }))
					}
					const start = Number(retOffset)
					const end = start + Number(retSize)
					const output = new Uint8Array(memory.buffer.slice(start, end))
					return {
						success: true,
						output,
						gasUsed,
						structLogs,
						...storageWritesOf(storage, params.address),
						...logsOf(logs),
					}
				}

				case 0xfd: {
					// REVERT — same as RETURN but success=false
					const revOffset = stack.pop()
					const revSize = stack.pop()
					if (revOffset === undefined || revSize === undefined) {
						return yield* Effect.fail(new WasmExecutionError({ message: "REVERT: stack underflow" }))
					}
					if (!inMemory(memory, revOffset, revSize)) {
						return yield* Effect.fail(new WasmExecutionError({ message: "REVERT: memory out of range" }))
					}
					const revStart = Number(revOffset)
					const revEnd = revStart + Number(revSize)
					const revOutput = new Uint8Array(memory.buffer.slice(revStart, revEnd))
					return { success: false, output: revOutput, gasUsed, structLogs }
				}

				default:
					return yield* Effect.fail(
						new WasmExecutionError({ message: `Unsupported opcode: 0x${opcode.toString(16).padStart(2, "0")}` }),
					)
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
			structLogs,
			...storageWritesOf(storage, params.address),
			...logsOf(logs),
		}
	})

// ---------------------------------------------------------------------------
// EvmWasmTest — mini interpreter Layer for testing
// ---------------------------------------------------------------------------

/**
 * Test layer using a pure TypeScript mini EVM interpreter.
 * No WASM binary required. Supports STOP, ADD, BALANCE (async), CALLDATASIZE,
 * CODECOPY, MLOAD, MSTORE, SLOAD (async), SSTORE, JUMPI, JUMPDEST, PUSH1,
 * LOG0..LOG4, RETURN, and REVERT.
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
export const makeEvmWasmTestWithCleanup = (tracker: {
	cleaned: boolean
}): Layer.Layer<EvmWasmService, never, never> =>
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
