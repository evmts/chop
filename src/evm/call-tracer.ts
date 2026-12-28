// Records the tree of calls that an execution makes, as Geth's callTracer reports it.

import type { EVMResult, InterpreterStep, Message } from "@ethereumjs/evm"
import { bigintToBytes32, bytesToHex } from "./conversions.js"
import type { ExecutionLog } from "./wasm.js"

/** A log with its place among the subcalls of the frame that emitted it. */
export interface FrameLog extends ExecutionLog {
	/** Number of subcalls made before the log. */
	readonly position: number
}

/** One call, creation or selfdestruct. */
export interface CallFrame {
	/** Opcode that started the frame. */
	readonly type: string
	readonly from: string
	/** Absent for a creation that failed. */
	readonly to?: string
	/** Absent for STATICCALL, which cannot carry any. */
	readonly value?: bigint
	readonly gas: bigint
	readonly gasUsed: bigint
	readonly input: Uint8Array
	readonly output: Uint8Array
	/** Why the frame failed, in Geth's words. */
	readonly error?: string
	readonly calls: readonly CallFrame[]
	/** Empty for a frame that failed or whose parent failed. */
	readonly logs: readonly FrameLog[]
}

type OpenFrame = { -readonly [K in keyof CallFrame]: CallFrame[K] } & { calls: OpenFrame[]; logs: FrameLog[] }

const STARTS_FRAME = new Set(["CALL", "CALLCODE", "DELEGATECALL", "STATICCALL", "CREATE", "CREATE2"])

/** Most memory that the frames of one trace can take. */
const MAX_TRACE_BYTES = 64 * 1024 * 1024

const FRAME_BYTES = 128

const NO_BYTES = new Uint8Array(0)

const MAX_DEPTH = 1024

/** Gas that a transfer adds to what the caller forwards. */
const CALL_STIPEND = 2300n

export const EXECUTION_REVERTED = "execution reverted"

const INSUFFICIENT_BALANCE = "insufficient balance for transfer"

const GETH_ERRORS: Record<string, string> = {
	revert: EXECUTION_REVERTED,
	"invalid JUMP": "invalid jump destination",
	"static state change": "write protection",
	"create collision": "contract address collision",
	"code size to deposit exceeds maximum code size": "max code size exceeded",
	"code store out of gas": "contract creation code storage out of gas",
	"initcode exceeds max initcode size": "max initcode size exceeded",
	"invalid bytecode deployed": "invalid code: must not begin with 0xef",
}

const INVALID_OPCODE = "invalid opcode"

/** EthereumJS treats every undefined opcode as INVALID. Geth names the byte. */
const invalidOpcode = (code: Message["code"], position: number): string => {
	const byte = code instanceof Uint8Array ? code[position] : undefined
	const name = byte === undefined || byte === 0xfe ? "INVALID" : `opcode 0x${byte.toString(16)} not defined`
	return `${INVALID_OPCODE}: ${name}`
}

const toAddress = (word = 0n) => bytesToHex(bigintToBytes32(BigInt.asUintN(160, word)).slice(12))

const dropLogs = (frame: OpenFrame): void => {
	frame.logs = []
	frame.calls.forEach(dropLogs)
}

export const callRecorder = () => {
	let root: OpenFrame | undefined
	const open: { readonly frame: OpenFrame; readonly message: Message }[] = []
	/** Latest step that should start a frame. The frame clears it. */
	let starting: InterpreterStep | undefined
	let position = 0
	/** Approximate size of the recorded frames. */
	let held = 0

	const add = (frame: OpenFrame) => {
		// Calls are cheap and can all pass the same large piece of memory, of which each frame needs a copy.
		held += FRAME_BYTES + frame.input.length
		if (held > MAX_TRACE_BYTES) throw new Error("The calls to trace hold more than 64 MiB. Lower the gas limit")
		const parent = open.at(-1)?.frame
		if (parent) parent.calls.push(frame)
		else root = frame
	}

	/** Without enough balance or depth no frame starts, and execution continues in the caller. Geth reports the attempt. */
	const addRefused = ({ opcode: { name: type }, stack, address, depth, memory }: InterpreterStep, gasLeft: bigint) => {
		const create = type.startsWith("CREATE")
		// CREATE takes value, offset, size. CALL and CALLCODE take gas, address, value, offset, size.
		const [value = 0n, offset = 0n, size = 0n] = create ? stack.slice(-3).reverse() : stack.slice(-5, -2).reverse()
		// The caller got all of this gas back, along with the stipend for a transfer.
		const stipend = create || value === 0n ? 0n : CALL_STIPEND
		const available = gasLeft - stipend
		const limit = available - available / 64n
		const requested = create ? limit : (stack.at(-1) ?? 0n)
		// Memory that the opcode itself added still reads as zero.
		const input = new Uint8Array(Number(size))
		if (size > 0n) input.set(memory.slice(Number(offset), Number(offset + size)))
		add({
			type,
			from: address.toString(),
			...(create ? {} : { to: toAddress(stack.at(-2)) }),
			value,
			gas: (requested < limit ? requested : limit) + stipend,
			gasUsed: 0n,
			input,
			output: NO_BYTES,
			error: depth >= MAX_DEPTH ? "max call depth exceeded" : INSUFFICIENT_BALANCE,
			calls: [],
			logs: [],
		})
	}

	return {
		root: (): CallFrame | undefined => root,

		/** Calls `done` once the step can run. */
		step: (step: InterpreterStep, done?: () => void): void => {
			if (starting && starting.depth === step.depth) addRefused(starting, step.gasLeft)
			const { name } = step.opcode
			position = step.pc
			starting = STARTS_FRAME.has(name) ? step : undefined
			if (name !== "SELFDESTRUCT") {
				done?.()
				return
			}
			step.stateManager.getAccount(step.address).then((account) => {
				add({
					type: name,
					from: step.address.toString(),
					to: toAddress(step.stack.at(-1)),
					value: account?.balance ?? 0n,
					gas: 0n,
					gasUsed: 0n,
					input: NO_BYTES,
					output: NO_BYTES,
					calls: [],
					logs: [],
				})
				done?.()
			}, done)
		},

		enter: (message: Message): void => {
			const { to, caller, value, gasLimit, data, delegatecall } = message
			const type = starting?.opcode.name ?? (to ? "CALL" : "CREATE")
			// Delegated code runs with the caller of its caller, so the address that delegates is the recipient.
			const from = delegatecall && to ? to : caller
			const frame: OpenFrame = {
				type,
				from: from.toString(),
				...(to ? { to: message.codeAddress.toString() } : {}),
				...(type === "STATICCALL" ? {} : { value }),
				gas: gasLimit,
				gasUsed: 0n,
				input: data.slice(),
				output: NO_BYTES,
				calls: [],
				logs: [],
			}
			starting = undefined
			add(frame)
			open.push({ frame, message })
		},

		log: ({ address, topics, data }: ExecutionLog): void => {
			const frame = open.at(-1)?.frame
			frame?.logs.push({ address, topics, data, position: frame.calls.length })
		},

		exit: ({ execResult: { executionGasUsed, returnValue, exceptionError } }: EVMResult): void => {
			const ended = open.pop()
			if (!ended) return
			const { frame, message } = ended
			frame.gasUsed = executionGasUsed
			if (!exceptionError) {
				open.push(ended)
				if (starting) addRefused(starting, frame.gas - executionGasUsed)
				open.pop()
				starting = undefined
				frame.output = returnValue
				// A creation learns its address while it runs.
				if (message.to) frame.to ??= message.to.toString()
				return
			}
			starting = undefined
			const [reason = ""] = exceptionError.error.split(" at ")
			frame.error = reason === INVALID_OPCODE ? invalidOpcode(message.code, position) : (GETH_ERRORS[reason] ?? reason)
			// Only REVERT returns data.
			if (reason === "revert") frame.output = returnValue
			// SELFDESTRUCT ends its frame, so it is what failed.
			if (frame.calls.at(-1)?.type === "SELFDESTRUCT") frame.calls.pop()
			dropLogs(frame)
		},
	}
}
