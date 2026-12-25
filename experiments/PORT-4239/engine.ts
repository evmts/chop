/**
 * From-scratch EVM engine (experiment). Written against the Yellow Paper / EIP rules for Prague.
 *
 * Shape: a synchronous generator that yields only when it needs an account or a storage slot from the
 * host. The caller decides how to answer, so the same core runs under Effect, promises or plain loops.
 *
 * Anything the chop host boundary cannot persist today (contract creation from a contract, nested value
 * transfer, SELFDESTRUCT) raises `Unsupported`. It is never turned into a quiet revert, because a quiet
 * revert is exactly how a development node misleads its user.
 */
import { createHash } from "node:crypto"
import { keccak256 } from "viem"

export type HostAccount = { readonly balance: bigint; readonly nonce: bigint; readonly code: Uint8Array }
export type HostRequest =
	| { readonly kind: "account"; readonly address: bigint }
	| { readonly kind: "storage"; readonly address: bigint; readonly slot: bigint }
type Reply = HostAccount | bigint
type Host<T> = Generator<HostRequest, T, Reply>

export type BlockEnv = {
	readonly number: bigint
	readonly timestamp: bigint
	readonly gasLimit: bigint
	readonly baseFee: bigint
	readonly chainId: bigint
}
/** Deliberate defects used as negative controls. They exist to prove that the gate can fail. */
export type Fault =
	| "sar-as-shr"
	| "sstore-dropped"
	| "log-topics-reversed"
	| "revert-keeps-writes"
	| "caller-lost-in-delegatecall"
	| "return-data-stale"
	| "signextend-noop"
	| "mapping-hash-truncated"

export type Message = {
	readonly code: Uint8Array
	readonly address: bigint
	readonly caller: bigint
	readonly value: bigint
	readonly data: Uint8Array
	readonly gas: number
}
export type Log = { readonly address: bigint; readonly topics: readonly bigint[]; readonly data: Uint8Array }
export type Outcome = {
	readonly success: boolean
	/** Why the outermost frame stopped abnormally (out of gas, bad jump, ...). Absent for REVERT. */
	readonly halted?: string
	readonly output: Uint8Array
	readonly gasUsed: number
	readonly writes: readonly { readonly address: bigint; readonly slot: bigint; readonly value: bigint }[]
	readonly logs: readonly Log[]
}

export class Unsupported extends Error {}
class Halt extends Error {}

const M256 = (1n << 256n) - 1n
const M160 = (1n << 160n) - 1n
const SIGN = 1n << 255n
const EMPTY = new Uint8Array(0)
const EMPTY_HASH = BigInt(keccak256(EMPTY))
const MAX_MEMORY = 1 << 26

const signed = (x: bigint): bigint => (x & SIGN ? x - (1n << 256n) : x)
const bool = (x: boolean): bigint => (x ? 1n : 0n)

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"))
export const toBig = (bytes: Uint8Array): bigint => {
	if (bytes.length === 0) return 0n
	let s = "0x"
	for (const b of bytes) s += HEX[b]
	return BigInt(s)
}
export const toBytes = (n: bigint, size: number): Uint8Array => {
	const out = new Uint8Array(size)
	for (let i = size - 1; i >= 0 && n > 0n; i--) {
		out[i] = Number(n & 0xffn)
		n >>= 8n
	}
	return out
}

const power = (base: bigint, exponent: bigint): bigint => {
	let result = 1n
	while (exponent > 0n) {
		if (exponent & 1n) result = (result * base) & M256
		base = (base * base) & M256
		exponent >>= 1n
	}
	return result
}

/** Per-code analysis: valid jump targets and decoded PUSH constants. Shared across executions. */
type Program = { readonly targets: Uint8Array; readonly constants: (bigint | undefined)[] }
const programs = new WeakMap<Uint8Array, Program>()
const analyse = (code: Uint8Array): Program => {
	const known = programs.get(code)
	if (known) return known
	const targets = new Uint8Array(code.length)
	const constants: (bigint | undefined)[] = new Array(code.length)
	for (let pc = 0; pc < code.length; pc++) {
		const op = code[pc] as number
		if (op === 0x5b) targets[pc] = 1
		else if (op >= 0x5f && op <= 0x7f) {
			const size = op - 0x5f
			// Code is implicitly followed by zeros, so a truncated immediate is right-padded.
			const immediate = new Uint8Array(size)
			immediate.set(code.subarray(pc + 1, pc + 1 + size))
			constants[pc] = toBig(immediate)
			pc += size
		}
	}
	const program = { targets, constants }
	programs.set(code, program)
	return program
}

/** Constant part of the gas schedule. Dynamic parts are charged in the instruction. */
const BASE = (() => {
	const t = new Int32Array(256).fill(-1)
	const set = (gas: number, ...ops: number[]) => {
		for (const op of ops) t[op] = gas
	}
	const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
	set(0, 0x00, 0xf3, 0xfd)
	set(1, 0x5b)
	set(2, 0x30, 0x32, 0x33, 0x34, 0x36, 0x38, 0x3a, 0x3d, ...span(0x41, 0x46), 0x48, 0x4a, 0x50, 0x58, 0x59, 0x5a, 0x5f)
	set(3, 0x01, 0x03, ...span(0x10, 0x1d), 0x35, 0x37, 0x39, 0x3e, 0x49, ...span(0x51, 0x53), 0x5e, ...span(0x60, 0x9f))
	set(5, 0x02, ...span(0x04, 0x07), 0x0b, 0x47)
	set(8, 0x08, 0x09, 0x56)
	set(10, 0x0a, 0x57)
	set(20, 0x40)
	set(30, 0x20)
	set(100, 0x5c, 0x5d)
	set(0, 0x31, 0x3b, 0x3c, 0x3f, 0x54, 0x55, 0xf1, 0xf2, 0xf4, 0xfa) // fully dynamic
	set(375, ...span(0xa0, 0xa4))
	set(0, 0xf0, 0xf5, 0xff) // recognised, but reported as Unsupported
	return t
})()

type Frame = Message & { readonly origin: bigint; readonly isStatic: boolean; readonly depth: number }
type FrameResult = { readonly ok: boolean; readonly output: Uint8Array; readonly gasLeft: number }

export class Machine {
	private readonly accounts = new Map<bigint, HostAccount>()
	private readonly originals = new Map<bigint, bigint>()
	private readonly storage = new Map<bigint, bigint>()
	private readonly transient = new Map<bigint, bigint>()
	private readonly warmAccounts = new Set<bigint>([0n])
	private readonly warmSlots = new Set<bigint>()
	private logs: Log[] = []
	private halted: string | undefined
	private readonly undo: (() => void)[] = []

	constructor(
		private readonly env: BlockEnv,
		private readonly fault?: Fault,
	) {
		for (let i = 1n; i <= 0x11n; i++) this.warmAccounts.add(i)
	}

	*execute(message: Message): Host<Outcome> {
		this.warmAccounts.add(message.address).add(message.caller)
		const result = yield* this.frame({ ...message, origin: message.caller, isStatic: false, depth: 0 })
		const writes = []
		if (result.ok || this.fault === "revert-keeps-writes") {
			for (const [key, value] of this.storage) {
				if (this.originals.get(key) !== value) writes.push({ address: key >> 256n, slot: key & M256, value })
			}
		}
		return {
			success: result.ok,
			...(this.halted ? { halted: this.halted } : {}),
			output: result.output,
			gasUsed: message.gas - result.gasLeft,
			writes,
			logs: result.ok ? this.logs : [],
		}
	}

	private *account(address: bigint): Host<HostAccount> {
		let account = this.accounts.get(address)
		if (!account) {
			account = (yield { kind: "account", address }) as HostAccount
			this.accounts.set(address, account)
		}
		return account
	}

	private *load(key: bigint): Host<bigint> {
		let value = this.storage.get(key)
		if (value === undefined) {
			value = (yield { kind: "storage", address: key >> 256n, slot: key & M256 }) as bigint
			this.storage.set(key, value)
			this.originals.set(key, value)
		}
		return value
	}

	private put<K, V>(map: Map<K, V>, key: K, value: V): void {
		const before = map.get(key)
		this.undo.push(() => (before === undefined ? map.delete(key) : map.set(key, before)))
		map.set(key, value)
	}

	private touch<K>(set: Set<K>, key: K): boolean {
		if (set.has(key)) return false
		set.add(key)
		this.undo.push(() => set.delete(key))
		return true
	}

	private *frame(m: Frame): Host<FrameResult> {
		const checkpoint = this.undo.length
		const logMark = this.logs.length
		const rollback = () => {
			if (this.fault === "revert-keeps-writes") return
			while (this.undo.length > checkpoint) (this.undo.pop() as () => void)()
			this.logs.length = logMark
		}
		try {
			const result = yield* this.run(m)
			if (!result.ok) rollback()
			return result
		} catch (error) {
			if (!(error instanceof Halt)) throw error
			rollback()
			if (m.depth === 0) this.halted = error.message
			return { ok: false, output: EMPTY, gasLeft: 0 }
		}
	}

	private *run(m: Frame): Host<FrameResult> {
		const { code, data } = m
		const { targets, constants } = analyse(code)
		const stack: bigint[] = []
		const self = m.address << 256n
		let memory = new Uint8Array(1024)
		let words = 0
		let gas = m.gas
		let returned: Uint8Array = EMPTY
		let pc = 0

		const charge = (amount: number): void => {
			gas -= amount
			if (gas < 0) throw new Halt("out of gas")
		}
		const pop = (): bigint => {
			const value = stack.pop()
			if (value === undefined) throw new Halt("stack underflow")
			return value
		}
		/** Charge for and reserve memory; returns the offset as a number. Zero-length access is free. */
		const reserve = (offset: bigint, size: bigint): number => {
			if (size === 0n) return 0
			const end = offset + size
			if (end > BigInt(MAX_MEMORY)) throw new Halt("memory limit")
			const need = Math.ceil(Number(end) / 32)
			if (need > words) {
				const cost = (w: number) => 3 * w + Math.floor((w * w) / 512)
				charge(cost(need) - cost(words))
				words = need
				if (need * 32 > memory.length) {
					const grown = new Uint8Array(Math.max(need * 32, memory.length * 2))
					grown.set(memory)
					memory = grown
				}
			}
			return Number(offset)
		}
		const wordCost = (unit: number, size: bigint): number => {
			if (size > BigInt(MAX_MEMORY)) throw new Halt("memory limit")
			return unit * Math.ceil(Number(size) / 32)
		}
		const slice = (offset: bigint, size: bigint): Uint8Array => {
			const at = reserve(offset, size)
			return memory.slice(at, at + Number(size))
		}
		/** Copy into memory, zero-filling whatever lies beyond the end of the source. */
		const copy = (source: Uint8Array, to: bigint, from: bigint, size: bigint): void => {
			charge(wordCost(3, size))
			const at = reserve(to, size)
			const length = Number(size)
			memory.fill(0, at, at + length)
			if (from < BigInt(source.length)) memory.set(source.subarray(Number(from), Number(from) + length), at)
		}
		const jump = (target: bigint): void => {
			if (target >= BigInt(code.length) || targets[Number(target)] !== 1) throw new Halt("bad jump")
			pc = Number(target)
		}
		const mutable = (): void => {
			if (m.isStatic) throw new Halt("write in static context")
		}

		for (;;) {
			const op = pc < code.length ? (code[pc] as number) : 0
			const base = BASE[op] as number
			if (base < 0) throw new Halt("invalid opcode")
			charge(base)

			if (op >= 0x5f && op <= 0x7f) {
				stack.push(constants[pc] as bigint)
				pc += op - 0x5e
			} else if (op >= 0x80 && op <= 0x8f) {
				const value = stack[stack.length - (op - 0x7f)]
				if (value === undefined) throw new Halt("stack underflow")
				stack.push(value)
				pc++
			} else if (op >= 0x90 && op <= 0x9f) {
				const top = stack.length - 1
				const other = top - (op - 0x8f)
				if (other < 0) throw new Halt("stack underflow")
				const held = stack[top] as bigint
				stack[top] = stack[other] as bigint
				stack[other] = held
				pc++
			} else {
				pc++
				switch (op) {
					case 0x00:
						return { ok: true, output: EMPTY, gasLeft: gas }
					case 0x01:
						stack.push((pop() + pop()) & M256)
						break
					case 0x02:
						stack.push((pop() * pop()) & M256)
						break
					case 0x03:
						stack.push((pop() - pop()) & M256)
						break
					case 0x04: {
						const a = pop()
						const b = pop()
						stack.push(b === 0n ? 0n : a / b)
						break
					}
					case 0x05: {
						const a = signed(pop())
						const b = signed(pop())
						stack.push(b === 0n ? 0n : (a / b) & M256)
						break
					}
					case 0x06: {
						const a = pop()
						const b = pop()
						stack.push(b === 0n ? 0n : a % b)
						break
					}
					case 0x07: {
						const a = signed(pop())
						const b = signed(pop())
						stack.push(b === 0n ? 0n : (a % b) & M256)
						break
					}
					case 0x08:
					case 0x09: {
						const a = pop()
						const b = pop()
						const n = pop()
						stack.push(n === 0n ? 0n : (op === 0x08 ? a + b : a * b) % n)
						break
					}
					case 0x0a: {
						const b = pop()
						const e = pop()
						charge(50 * Math.ceil((e === 0n ? 0 : e.toString(2).length) / 8))
						stack.push(power(b, e))
						break
					}
					case 0x0b: {
						const k = pop()
						const x = pop()
						if (k > 30n || this.fault === "signextend-noop") stack.push(x)
						else stack.push(BigInt.asIntN((Number(k) + 1) * 8, x) & M256)
						break
					}
					case 0x10:
						stack.push(bool(pop() < pop()))
						break
					case 0x11:
						stack.push(bool(pop() > pop()))
						break
					case 0x12:
						stack.push(bool(signed(pop()) < signed(pop())))
						break
					case 0x13:
						stack.push(bool(signed(pop()) > signed(pop())))
						break
					case 0x14:
						stack.push(bool(pop() === pop()))
						break
					case 0x15:
						stack.push(bool(pop() === 0n))
						break
					case 0x16:
						stack.push(pop() & pop())
						break
					case 0x17:
						stack.push(pop() | pop())
						break
					case 0x18:
						stack.push(pop() ^ pop())
						break
					case 0x19:
						stack.push(pop() ^ M256)
						break
					case 0x1a: {
						const i = pop()
						const x = pop()
						stack.push(i > 31n ? 0n : (x >> (8n * (31n - i))) & 0xffn)
						break
					}
					case 0x1b: {
						const n = pop()
						const x = pop()
						stack.push(n > 255n ? 0n : (x << n) & M256)
						break
					}
					case 0x1c: {
						const n = pop()
						const x = pop()
						stack.push(n > 255n ? 0n : x >> n)
						break
					}
					case 0x1d: {
						const n = pop()
						const x = this.fault === "sar-as-shr" ? pop() : signed(pop())
						stack.push((n > 255n ? (x < 0n ? -1n : 0n) : x >> n) & M256)
						break
					}
					case 0x20: {
						const offset = pop()
						const size = pop()
						charge(wordCost(6, size))
						const hash = BigInt(keccak256(slice(offset, size)))
						stack.push(this.fault === "mapping-hash-truncated" && size === 64n ? hash & 0xffn : hash)
						break
					}
					case 0x30:
						stack.push(m.address)
						break
					case 0x31: {
						const address = pop() & M160
						charge(this.touch(this.warmAccounts, address) ? 2600 : 100)
						stack.push((yield* this.account(address)).balance + (address === m.address ? m.value : 0n))
						break
					}
					case 0x32:
						stack.push(m.origin)
						break
					case 0x33:
						stack.push(m.caller)
						break
					case 0x34:
						stack.push(m.value)
						break
					case 0x35: {
						const at = pop()
						const word = new Uint8Array(32)
						if (at < BigInt(data.length)) word.set(data.subarray(Number(at), Number(at) + 32))
						stack.push(toBig(word))
						break
					}
					case 0x36:
						stack.push(BigInt(data.length))
						break
					case 0x37:
						copy(data, pop(), pop(), pop())
						break
					case 0x38:
						stack.push(BigInt(code.length))
						break
					case 0x39:
						copy(code, pop(), pop(), pop())
						break
					case 0x3a:
						stack.push(this.env.baseFee)
						break
					case 0x3b: {
						const address = pop() & M160
						charge(this.touch(this.warmAccounts, address) ? 2600 : 100)
						stack.push(BigInt((yield* this.account(address)).code.length))
						break
					}
					case 0x3c: {
						const address = pop() & M160
						charge(this.touch(this.warmAccounts, address) ? 2600 : 100)
						copy((yield* this.account(address)).code, pop(), pop(), pop())
						break
					}
					case 0x3d:
						stack.push(BigInt(returned.length))
						break
					case 0x3e: {
						const to = pop()
						const from = pop()
						const size = pop()
						if (from + size > BigInt(returned.length)) throw new Halt("return data out of bounds")
						copy(returned, to, from, size)
						break
					}
					case 0x3f: {
						const address = pop() & M160
						charge(this.touch(this.warmAccounts, address) ? 2600 : 100)
						const a = yield* this.account(address)
						const absent = a.balance === 0n && a.nonce === 0n && a.code.length === 0
						stack.push(absent ? 0n : a.code.length === 0 ? EMPTY_HASH : BigInt(keccak256(a.code)))
						break
					}
					case 0x41:
					case 0x44:
						stack.push(0n) // coinbase and prevrandao are not modelled by the chop host
						break
					case 0x42:
						stack.push(this.env.timestamp)
						break
					case 0x43:
						stack.push(this.env.number)
						break
					case 0x45:
						stack.push(this.env.gasLimit)
						break
					case 0x46:
						stack.push(this.env.chainId)
						break
					case 0x47:
						stack.push((yield* this.account(m.address)).balance + (m.depth === 0 ? m.value : 0n))
						break
					case 0x48:
						stack.push(this.env.baseFee)
						break
					case 0x4a:
						stack.push(1n)
						break
					case 0x50:
						pop()
						break
					case 0x51:
						stack.push(toBig(slice(pop(), 32n)))
						break
					case 0x52: {
						const at = reserve(pop(), 32n)
						memory.set(toBytes(pop(), 32), at)
						break
					}
					case 0x53: {
						const at = reserve(pop(), 1n)
						memory[at] = Number(pop() & 0xffn)
						break
					}
					case 0x54: {
						const key = self | pop()
						charge(this.touch(this.warmSlots, key) ? 2100 : 100)
						stack.push(yield* this.load(key))
						break
					}
					case 0x55: {
						mutable()
						if (gas <= 2300) throw new Halt("SSTORE stipend")
						const key = self | pop()
						const value = pop()
						const cold = this.touch(this.warmSlots, key) ? 2100 : 0
						const current = yield* this.load(key)
						const original = this.originals.get(key)
						const dirty = current === value || current !== original
						charge(cold + (dirty ? 100 : original === 0n ? 20000 : 2900))
						if (this.fault !== "sstore-dropped") this.put(this.storage, key, value)
						break
					}
					case 0x56:
						jump(pop())
						break
					case 0x57: {
						const target = pop()
						if (pop() !== 0n) jump(target)
						break
					}
					case 0x58:
						stack.push(BigInt(pc - 1))
						break
					case 0x59:
						stack.push(BigInt(words * 32))
						break
					case 0x5a:
						stack.push(BigInt(gas))
						break
					case 0x5b:
						break
					case 0x5c:
						stack.push(this.transient.get(self | pop()) ?? 0n)
						break
					case 0x5d: {
						mutable()
						const key = self | pop()
						this.put(this.transient, key, pop())
						break
					}
					case 0x5e: {
						const to = pop()
						const from = pop()
						const size = pop()
						charge(wordCost(3, size))
						reserve(to > from ? to : from, size)
						if (size > 0n) memory.copyWithin(Number(to), Number(from), Number(from + size))
						break
					}
					case 0xa0:
					case 0xa1:
					case 0xa2:
					case 0xa3:
					case 0xa4: {
						mutable()
						const offset = pop()
						const size = pop()
						const topics = Array.from({ length: op - 0xa0 }, pop)
						charge(375 * topics.length)
						const body = slice(offset, size)
						charge(8 * body.length)
						if (this.fault === "log-topics-reversed") topics.reverse()
						this.logs.push({ address: m.address, topics, data: body })
						break
					}
					case 0xf3:
						return { ok: true, output: slice(pop(), pop()), gasLeft: gas }
					case 0xfd:
						return { ok: false, output: slice(pop(), pop()), gasLeft: gas }
					case 0xf1:
					case 0xf4:
					case 0xfa: {
						const requested = pop()
						const target = pop() & M160
						const value = op === 0xf1 ? pop() : 0n
						const inOffset = pop()
						const inSize = pop()
						const outOffset = pop()
						const outSize = pop()
						if (value !== 0n) {
							mutable()
							throw new Unsupported("CALL with value (the chop host cannot persist a nested transfer)")
						}
						// Memory grows once, to the larger of the input and output regions.
						reserve(inOffset, inSize)
						reserve(outOffset, outSize)
						const input = slice(inOffset, inSize)
						charge(this.touch(this.warmAccounts, target) ? 2600 : 100)
						const available = gas - Math.floor(gas / 64)
						const allowance = requested < BigInt(available) ? Number(requested) : available
						let result: FrameResult
						if (m.depth >= 1024) result = { ok: false, output: EMPTY, gasLeft: allowance }
						else if (target >= 1n && target <= 0x11n) result = precompile(target, input, allowance)
						else {
							const delegated = op === 0xf4
							result = yield* this.frame({
								code: (yield* this.account(target)).code,
								address: delegated ? m.address : target,
								caller: delegated && this.fault !== "caller-lost-in-delegatecall" ? m.caller : m.address,
								value: delegated ? m.value : 0n,
								data: input,
								gas: allowance,
								origin: m.origin,
								isStatic: m.isStatic || op === 0xfa,
								depth: m.depth + 1,
							})
						}
						gas -= allowance - result.gasLeft
						if (this.fault !== "return-data-stale") returned = result.output
						const kept = result.output.subarray(0, Number(outSize))
						if (kept.length > 0) memory.set(kept, Number(outOffset))
						stack.push(bool(result.ok))
						break
					}
					case 0xf0:
					case 0xf5:
						throw new Unsupported("CREATE from a contract (the chop host cannot persist a nested deployment)")
					default:
						throw new Unsupported(`opcode 0x${op.toString(16).padStart(2, "0")}`)
				}
			}
			if (stack.length > 1024) throw new Halt("stack overflow")
		}
	}
}

/** SHA-256 (through node:crypto) and identity. Every other precompile is reported, not faked. */
const precompile = (address: bigint, input: Uint8Array, gas: number): FrameResult => {
	const words = Math.ceil(input.length / 32)
	const cost = address === 2n ? 60 + 12 * words : address === 4n ? 15 + 3 * words : undefined
	if (cost === undefined) throw new Unsupported(`precompile 0x${address.toString(16).padStart(2, "0")}`)
	if (cost > gas) return { ok: false, output: EMPTY, gasLeft: 0 }
	const output = address === 2n ? new Uint8Array(createHash("sha256").update(input).digest()) : input.slice()
	return { ok: true, output, gasLeft: gas - cost }
}
