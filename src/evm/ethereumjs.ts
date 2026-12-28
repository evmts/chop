import { type CustomCrypto, createCustomCommon, Mainnet } from "@ethereumjs/common"
import type { InterpreterStep } from "@ethereumjs/evm"
import { Address } from "@ethereumjs/util"
import { Effect, Layer } from "effect"
import { callRecorder } from "./call-tracer.js"
import { bytesToBigint, bytesToHex, hexToBytes } from "./conversions.js"
import { WasmExecutionError } from "./errors.js"
import { HostState } from "./host-state.js"
import { supportedHardfork } from "./release-spec.js"
import type { StructLog } from "./trace-types.js"
import {
	EvmWasmService,
	type EvmWasmShape,
	type ExecuteParams,
	type ExecuteResult,
	type HostCallbacks,
} from "./wasm.js"

const DEFAULT_GAS = 10_000_000n

const CALLS = new Set(["CALL", "CALLCODE", "DELEGATECALL", "STATICCALL"])

/**
 * Fee of a step. Like Geth, a call also counts the gas it forwards, which EIP-150 caps at 63/64 of what is left.
 * A creation counts only its own fee.
 */
const stepCost = ({ opcode, gasLeft, stack }: InterpreterStep): bigint => {
	// Despite its name this field already includes the static fee.
	const fee = opcode.dynamicFee ?? BigInt(opcode.fee)
	const requested = stack.at(-1)
	if (!CALLS.has(opcode.name) || requested === undefined || fee > gasLeft) return fee
	const available = gasLeft - fee
	const limit = available - available / 64n
	return fee + (requested < limit ? requested : limit)
}

/** Opcodes that take the address of another account from the top of the stack. */
const ACCOUNT_READS = new Set(["BALANCE", "EXTCODESIZE", "EXTCODECOPY", "EXTCODEHASH", "SELFDESTRUCT"])

/** Collects what an access list for this execution would contain. An account in `warm` appears only for its slots. */
const accessRecorder = (warm: ReadonlySet<string>) => {
	const accessed = new Map<string, Set<string>>()
	const slotsOf = (address: string) => {
		const slots = accessed.get(address) ?? new Set<string>()
		accessed.set(address, slots)
		return slots
	}
	let first: string | undefined
	const record = ({ opcode: { name }, stack, address }: InterpreterStep) => {
		const self = address.toString()
		// The outermost code runs at the recipient or at the created address. Both start warm.
		first ??= self
		if (name === "SLOAD" || name === "SSTORE") {
			const slot = stack.at(-1)
			if (slot !== undefined) slotsOf(self).add(`0x${slot.toString(16).padStart(64, "0")}`)
			return
		}
		const target = ACCOUNT_READS.has(name) ? stack.at(-1) : CALLS.has(name) ? stack.at(-2) : undefined
		if (target === undefined) return
		const account = `0x${BigInt.asUintN(160, target).toString(16).padStart(40, "0")}`
		if (account !== first && !warm.has(account)) slotsOf(account)
	}
	return { accessed, record }
}

const toStructLog = (step: InterpreterStep): StructLog => ({
	pc: step.pc,
	op: step.opcode.name,
	gas: step.gasLeft,
	gasCost: stepCost(step),
	depth: step.depth + 1,
	stack: step.stack.map((word) => word.toString(16).padStart(64, "0")),
	memory: [],
	storage: {},
})

/** EIP-4844 point evaluation precompile. */
const KZG_PRECOMPILE = `0x${"00".repeat(19)}0a`

let kzg: Promise<NonNullable<CustomCrypto["kzg"]>> | undefined
/** The trusted setup takes noticeable time to load, so load it once and only for code that needs it. */
const loadKzg = () => {
	kzg ??= Promise.all([import("micro-eth-signer/kzg.js"), import("@paulmillr/trusted-setups/fast-kzg.js")]).then(
		([{ KZG }, { trustedSetup }]) => new KZG(trustedSetup) as NonNullable<CustomCrypto["kzg"]>,
	)
	return kzg
}

const toAddress = (bytes: Uint8Array = new Uint8Array(20)): Effect.Effect<Address, WasmExecutionError> =>
	bytes.length === 20
		? Effect.succeed(new Address(bytes))
		: Effect.fail(new WasmExecutionError({ message: `Expected a 20-byte address, got ${bytes.length} bytes` }))

/**
 * Full EVM: nested calls, contract creation, precompiles, logs, gas metering and refunds.
 * EthereumJS loads on the first execution, so commands that never run code do not pay for it.
 */
export const EvmLive = (hardfork = "prague"): Layer.Layer<EvmWasmService> =>
	Layer.effect(
		EvmWasmService,
		Effect.gen(function* () {
			const runtime = yield* Effect.runtime<never>()

			const run = (
				params: ExecuteParams,
				host: HostCallbacks,
				steps?: StructLog[],
			): Effect.Effect<ExecuteResult, WasmExecutionError> =>
				Effect.gen(function* () {
					const caller = yield* toAddress(params.caller)
					const target = params.create ? undefined : yield* toAddress(params.address)
					const state = new HostState(runtime, host, {
						address: caller.toString(),
						...(params.nonce === undefined ? {} : { nonce: params.nonce }),
						prepaidGas: params.prepaidGas ?? 0n,
					})
					const execute = async (): Promise<ExecuteResult> => {
						const { createEVM } = await import("@ethereumjs/evm")
						const { block } = params
						const customCrypto: CustomCrypto = {}
						const evm = await createEVM({
							// The EVM registers listeners on its chain configuration, so each run owns one.
							common: createCustomCommon({ chainId: String(block?.chainId ?? 0n) }, Mainnet, {
								hardfork: supportedHardfork(hardfork),
								customCrypto,
							}),
							stateManager: state,
							blockchain: {
								getBlock: async (number) => {
									const hash = await state.blockHash(BigInt(number))
									return { hash: () => hash }
								},
								putBlock: async () => {},
								shallowCopy() {
									return this
								},
							},
						})
						// The EVM waits for a listener that takes a callback. The precompile itself verifies synchronously.
						evm.events.on("beforeMessage", (message, done) => {
							if (customCrypto.kzg || !message.to || message.codeAddress.toString() !== KZG_PRECOMPILE) return done?.()
							loadKzg().then((loaded) => {
								customCrypto.kzg = loaded
								done?.()
							}, done)
						})
						if (steps) evm.events.on("step", (step) => void steps.push(toStructLog(step)))

						const coinbase = new Address(block?.coinbase ?? new Uint8Array(20))
						// EIP-2929 and EIP-3651 addresses that start warm. runCall warms a created address itself.
						for (const address of [caller, coinbase, ...(target ? [target] : [])]) {
							evm.journal.addAlwaysWarmAddress(address.toString())
						}
						for (const address of evm.precompiles.keys()) evm.journal.addAlwaysWarmAddress(address)
						const access = params.recordAccess
							? accessRecorder(
									new Set([caller.toString(), ...[...evm.precompiles.keys()].map((address) => `0x${address}`)]),
								)
							: undefined
						if (access) evm.events.on("step", access.record)
						const accessed = access ? { accessed: access.accessed } : {}
						const calls = params.recordCalls ? callRecorder() : undefined
						if (calls) {
							evm.events.on("beforeMessage", calls.enter)
							evm.events.on("step", (step, done) => calls.step(step, done))
							evm.events.on("log", ({ log: [address, topics, data] }) => calls.log({ address, topics, data }))
							evm.events.on("afterMessage", calls.exit)
						}
						for (const { address, storageKeys } of params.accessList ?? []) {
							evm.journal.addAlwaysWarmAddress(bytesToHex(address))
							for (const key of storageKeys) evm.journal.addAlwaysWarmSlot(bytesToHex(address), bytesToHex(key))
						}

						const { createdAddress, execResult } = await evm.runCall({
							caller,
							...(target ? { to: target } : {}),
							// Creation takes its init code from data. Other code overrides what is stored at the target.
							...(params.create ? { data: params.bytecode ?? new Uint8Array(0) } : {}),
							...(params.calldata ? { data: params.calldata } : {}),
							...(params.create || params.bytecode === undefined ? {} : { code: params.bytecode }),
							value: params.value ? bytesToBigint(params.value) : 0n,
							gasLimit: params.gas ?? DEFAULT_GAS,
							gasPrice: params.gasPrice ?? 0n,
							block: {
								header: {
									number: block?.number ?? 0n,
									// Overrides such as evm_setNextBlockTimestamp accept more than 256 bits.
									timestamp: BigInt.asUintN(256, block?.timestamp ?? 0n),
									gasLimit: BigInt.asUintN(256, block?.gasLimit ?? 0n),
									baseFeePerGas: BigInt.asUintN(256, block?.baseFee ?? 0n),
									coinbase,
									difficulty: 0n,
									// Devnet headers carry a zero mixHash and no blobs, which cost at least one wei.
									prevRandao: block?.prevRandao ?? new Uint8Array(32),
									slotNumber: 0n,
									getBlobGasPrice: () => block?.blobBaseFee ?? 1n,
								},
							},
						})

						const call = calls?.root()
						const recorded = { ...accessed, ...(call ? { call } : {}) }
						const { exceptionError, executionGasUsed: gasUsed, returnValue: output } = execResult
						if (exceptionError) {
							// A jump error ends with the code hash and position. Keep only the reason.
							const [reason = ""] = exceptionError.error.split(" at ")
							// The transfer itself was impossible, so no code ran. A nested shortfall never gets here.
							if (reason === "insufficient balance") throw new Error("Insufficient balance for the transferred value")
							const halt = reason === "revert" ? {} : { halt: reason }
							return { success: false, output, gasUsed, reads: state.reads, ...halt, ...recorded }
						}
						// EIP-6780 removes a contract only in the transaction that created it.
						for (const address of execResult.selfdestruct?.keys() ?? []) {
							if (!evm.common.isActivatedEIP(6780) || execResult.createdAddresses?.has(address)) {
								await state.deleteAccount(new Address(hexToBytes(address)))
							}
						}
						const logs = execResult.logs ?? []
						return {
							success: true,
							output,
							gasUsed,
							refund: execResult.gasRefund ?? 0n,
							...(createdAddress ? { createdAddress: createdAddress.bytes } : {}),
							...(logs.length === 0
								? {}
								: { logs: logs.map(([address, topics, data]) => ({ address, topics, data })) }),
							reads: state.reads,
							...recorded,
							...state.changes(),
						}
					}
					return yield* Effect.tryPromise({
						try: execute,
						catch: (cause) =>
							new WasmExecutionError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
					}).pipe(
						// Report the host's own failure or defect instead of the rejection it caused.
						Effect.catchAll((error) => state.failure ?? Effect.fail(error)),
					)
				})

			return {
				execute: (params) => run(params, {}),
				executeAsync: (params, callbacks) => run(params, callbacks),
				executeWithTrace: (params, callbacks) =>
					Effect.suspend(() => {
						const structLogs: StructLog[] = []
						return Effect.map(run(params, callbacks, structLogs), (result) => ({ ...result, structLogs }))
					}),
			} satisfies EvmWasmShape
		}),
	)
