// Host for evm.wasm. keccak256 and precompiles come from @tevm/voltaire, already a chop dependency.
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"

// CHOP_DIR points at an installed chop checkout; default is the checkout this directory lives in.
const chopDir = process.env.CHOP_DIR ?? new URL("../..", import.meta.url).pathname
export const chopRequire = createRequire(pathToFileURL(`${chopDir}/package.json`))
const Precompiles = chopRequire("@tevm/voltaire/precompiles")
const module_ = new WebAssembly.Module(readFileSync(new URL("./evm.wasm", import.meta.url)))
const keccakModule = new WebAssembly.Module(
	readFileSync(new URL("./wasm/crypto/keccak256.wasm", pathToFileURL(chopRequire.resolve("@tevm/voltaire")))),
)

export const hex = (b) => `0x${Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex")}`
export const bytes = (h) => {
	if (typeof h !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(h)) throw new Error(`invalid hex: ${String(h).slice(0, 40)}`)
	return Buffer.from(h.slice(2), "hex")
}
export const word = (n) => {
	const v = BigInt(n)
	if (v < 0n || v >> 256n) throw new Error("value does not fit 256 bits")
	return Buffer.from(v.toString(16).padStart(64, "0"), "hex")
}
const addr20 = (a) => {
	const b = typeof a === "string" ? bytes(a) : a
	if (b.length !== 20) throw new Error("address must be 20 bytes")
	return b
}

export const ERRORS = ["ok", "revert", "out of gas", "invalid opcode", "stack underflow", "stack overflow",
	"invalid jump", "state change in static call", "return data out of bounds", "invalid deployed code",
	"address collision", "precompile failure"]
const ENGINE = ["", "EVM memory", "init code region", "log region", "return data region", "heap", "precompile not available"]
const INVALID = ["", "intrinsic gas too low", "insufficient funds", "init code too large"]
const LARGE = 1 << 20

/** The candidate hit one of its own limits. The transaction has no result; state is unchanged. */
export class EngineLimitError extends Error {}
export class InvalidTransactionError extends Error {}

export const makeKeccak = () => {
	const k = new WebAssembly.Instance(keccakModule).exports
	const base = (k.memory.buffer.byteLength + 63) & ~63
	k.memory.grow(1)
	let cap = k.memory.buffer.byteLength - base - 32
	let view = new Uint8Array(k.memory.buffer)
	return (src, ptr, len, dst, out) => {
		if (len > cap) {
			k.memory.grow(Math.ceil((len - cap) / 65536))
			cap = k.memory.buffer.byteLength - base - 32
			view = new Uint8Array(k.memory.buffer)
		}
		view.set(src.subarray(ptr, ptr + len), base + 32)
		k.keccak256Hash(base + 32, len, base)
		for (let i = 0; i < 32; i++) dst[out + i] = view[base + i]
	}
}
const sharedKeccak = makeKeccak()
export const keccak256 = (data) => {
	const out = new Uint8Array(32)
	sharedKeccak(data, 0, data.length, out, 0)
	return out
}

export class Evm {
	#x; #u8; #dv; #io; #env; #off; #live = 0; #dead = false
	constructor({ hardfork = "prague", blockHash = () => new Uint8Array(32) } = {}) {
		if (hardfork !== "prague" && hardfork !== "cancun") throw new Error(`unsupported hardfork: ${hardfork}`)
		const keccak = makeKeccak()
		const env = {
			keccak: (p, n, out) => keccak(this.#mem(), p, n, this.#u8, out),
			precompile: (id, p, n, gas, out, outLen) => {
				const m = this.#mem()
				const limit = gas
				let r
				try {
					r = Precompiles.execute(`0x${id.toString(16).padStart(40, "0")}`, m.slice(p, p + n), limit, hardfork)
				} catch {
					return -2n
				}
				if (!r.success || r.gasUsed > limit) return -1n
				if (r.output.length > LARGE) return -2n
				m.set(r.output, out)
				this.#dv.setUint32(outLen, r.output.length, true)
				return r.gasUsed
			},
			blockhash: (n, out) => this.#mem().set(blockHash(n), out),
		}
		this.#x = new WebAssembly.Instance(module_, { env }).exports
		this.#io = this.#x.io()
		this.#env = this.#x.env()
		const L = (i) => this.#env + this.#x.layout(i)
		this.#off = { bytes: L(1), flags: L(2), gas: L(3), status: L(4), gasUsed: L(5), created: L(6), failErr: L(7), site: this.#x.layout(8) }
		this.#mem()
		this.#dv.setUint32(this.#off.flags + 12, hardfork === "prague" ? 1 : 0, true)
	}
	// memory.grow detaches the old buffer, so views are refreshed on use.
	#mem() {
		if (this.#dead) throw new EngineLimitError("the engine stopped after a trap")
		if (this.#u8?.buffer !== this.#x.memory.buffer) {
			this.#u8 = new Uint8Array(this.#x.memory.buffer)
			this.#dv = new DataView(this.#x.memory.buffer)
		}
		return this.#u8
	}
	#call(name, ...args) {
		try {
			return this.#x[name](...args)
		} catch (e) {
			this.#dead = true
			throw new EngineLimitError(`engine trap: ${e.message}`)
		}
	}
	setBlock({ number, timestamp, baseFee, gasLimit, prevrandao = 0n, chainId, blobBaseFee = 1n, coinbase }) {
		const m = this.#mem()
		;[number, timestamp, baseFee, gasLimit, prevrandao, chainId, blobBaseFee].forEach((v, i) => m.set(word(v).reverse(), this.#env + 32 * i))
		m.set(addr20(coinbase), this.#off.bytes)
	}
	account(address) {
		this.#mem().set(addr20(address), this.#io)
		this.#call("getAccount")
		const m = this.#mem(), o = this.#io
		const p = this.#dv.getUint32(o + 72, true)
		return {
			balance: BigInt(hex(m.subarray(o + 32, o + 64))),
			nonce: this.#dv.getBigUint64(o + 64, true),
			code: m.slice(p, p + this.#dv.getUint32(o + 76, true)),
			codeHash: m.slice(o + 80, o + 112),
		}
	}
	setBalance(a, v) { const m = this.#mem(); m.set(addr20(a), this.#io); m.set(word(v), this.#io + 32); this.#call("setBalance") }
	setNonce(a, v) { this.#mem().set(addr20(a), this.#io); this.#call("setNonce", BigInt(v)) }
	setCode(a, code) {
		if (code.length > 900_000) throw new Error("code too large")
		if (code[0] === 0xef && code[1] === 0x01) throw new EngineLimitError("EIP-7702 delegation is not supported")
		const m = this.#mem(); m.set(addr20(a), this.#io); m.set(code, this.#io + 32); this.#call("setCode", code.length)
	}
	storage(a, slot) {
		const m = this.#mem(); m.set(addr20(a), this.#io); m.set(word(slot), this.#io + 32); this.#call("getStorage")
		return BigInt(hex(this.#mem().subarray(this.#io + 64, this.#io + 96)))
	}
	setStorage(a, slot, v) {
		const m = this.#mem(); m.set(addr20(a), this.#io); m.set(word(slot), this.#io + 32); m.set(word(v), this.#io + 64); this.#call("setStorage")
	}
	#mark() { this.#call("checkpoint"); return this.#mem().slice(this.#io, this.#io + 24) }
	#restore(c) { this.#mem().set(c, this.#io); this.#call("restore") }
	/** Constant-size checkpoint. Restore an outer one and every later one becomes invalid. */
	snapshot() { this.#live++; return this.#mark() }
	revert(c) { this.#live--; this.#restore(c) }
	release() { this.#live-- }

	/** Run a transaction. With `call: true` nothing persists and no fee is charged. */
	transact({ from, to, data = new Uint8Array(0), value = 0n, gas = 30_000_000n, gasPrice = 0n, call = false }) {
		if (data.length > this.#x.ioCap()) throw new InvalidTransactionError("calldata too large")
		if (!this.#live) this.#call("forget")
		const mark = this.#mark()
		const m = this.#mem(), o = this.#off, dv = this.#dv
		m.set(word(gasPrice).reverse(), this.#env + 32 * 7)
		m.set(word(value).reverse(), this.#env + 32 * 8)
		m.set(addr20(from), o.bytes + 20)
		if (to) m.set(addr20(to), o.bytes + 40)
		dv.setUint32(o.flags, to ? 0 : 1, true)
		dv.setUint32(o.flags + 4, data.length, true)
		dv.setUint32(o.flags + 8, call ? 1 : 0, true)
		dv.setBigInt64(o.gas, BigInt(gas), true)
		m.set(data, this.#io)
		const ran = this.#call("transact")
		const mem = this.#mem()
		const r = Array.from(new Uint32Array(mem.buffer, o.status, 10))
		const [status, err, engine, rdPtr, rdLen, logPtr, logBytes, logCount, chainLen, chainPtr] = r
		if (!ran) { this.#restore(mark); throw new InvalidTransactionError(INVALID[err]) }
		if (engine) { this.#restore(mark); throw new EngineLimitError(`engine limit: ${ENGINE[engine]}`) }
		const failure = chainLen ? this.#sites(chainPtr, chainLen) : undefined
		const result = {
			success: status === 1,
			error: status ? undefined : ERRORS[err],
			output: mem.slice(rdPtr, rdPtr + rdLen),
			gasUsed: this.#dv.getBigInt64(o.gasUsed, true),
			logs: logCount ? this.#logs(logPtr, logBytes) : [],
			...(to ? {} : { created: hex(mem.slice(o.created, o.created + 20)) }),
			...(failure ? { failure: { reason: ERRORS[this.#dv.getUint32(o.failErr, true)], sites: failure,
				trail: Array.from(new Uint32Array(mem.buffer, this.#dv.getUint32(o.failErr + 4, true), this.#dv.getUint32(o.failErr + 8, true))) } } : {}),
		}
		if (call) this.#restore(mark)
		return result
	}
	#logs(p, n) {
		const m = this.#mem(), out = []
		for (const end = p + n; p < end; ) {
			const k = this.#dv.getUint32(p + 20, true), len = this.#dv.getUint32(p + 24, true)
			out.push({
				address: hex(m.subarray(p, p + 20)),
				topics: Array.from({ length: k }, (_, i) => hex(m.subarray(p + 32 + 32 * i, p + 64 + 32 * i))),
				data: hex(m.subarray(p + 32 + 32 * k, p + 32 + 32 * k + len)),
			})
			p += (32 + 32 * k + len + 15) & ~15
		}
		return out
	}
	#sites(p, n) {
		const m = this.#mem()
		return Array.from({ length: n }, (_, i) => {
			const s = p + i * this.#off.site, at = (k) => this.#dv.getUint32(s + 20 + 4 * k, true)
			return { address: hex(m.subarray(s, s + 20)), code: m.slice(at(0), at(0) + at(1)), pc: at(2), isInit: at(3) === 1 }
		})
	}
	heapBytes() { return this.#x.heapUsed() }
}
