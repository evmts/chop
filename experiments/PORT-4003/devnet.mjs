// Development chain on top of Evm: one block per transaction, receipts, logs, snapshots, JSON-RPC methods.
import { Evm, EngineLimitError, InvalidTransactionError, bytes, hex, keccak256, word } from "./evm.mjs"
import { explain } from "./sol.mjs"

const ETHER = 10n ** 18n
const ZERO = `0x${"00".repeat(20)}`
const q = (n) => `0x${BigInt(n).toString(16)}`
// Public development addresses, the same ones chop and Anvil fund.
export const ACCOUNTS = ["0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
	"0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", "0x90f79bf6eb2c4f870365e785982e1f101e93b906"]

export class RpcError extends Error {
	constructor(code, message, data) { super(message); this.code = code; this.data = data }
}
const UNSUPPORTED = ["accessList", "blobVersionedHashes", "blobs", "authorizationList"]

export class Devnet {
	constructor({ chainId = 31337n, hardfork = "prague", gasLimit = 30_000_000n, baseFee = 1_000_000_000n, artifacts = [], timestamp = BigInt(Math.floor(Date.now() / 1000)) } = {}) {
		this.chainId = BigInt(chainId); this.gasLimit = gasLimit; this.baseFee = baseFee; this.artifacts = artifacts
		this.blocks = []; this.txs = new Map(); this.snapshots = []
		this.evm = new Evm({ hardfork, blockHash: (n) => bytes(this.blocks[Number(n)]?.hash ?? `0x${"00".repeat(32)}`) })
		for (const a of ACCOUNTS) this.evm.setBalance(a, 10_000n * ETHER)
		this.#push(timestamp, [])
	}
	get head() { return this.blocks.at(-1) }
	#push(timestamp, txs, gasUsed = 0n) {
		const parentHash = this.blocks.at(-1)?.hash ?? `0x${"00".repeat(32)}`
		const number = BigInt(this.blocks.length)
		const hash = hex(keccak256(Buffer.concat([bytes(parentHash), word(number), word(timestamp), ...txs.map((t) => bytes(t))])))
		this.blocks.push({ number, hash, parentHash, timestamp, gasUsed, txs })
		return this.head
	}
	// eth_call sees the current head block (as geth and Anvil do); a transaction sees the next one.
	#env(pending) {
		const now = this.nextTimestamp ?? BigInt(Math.floor(Date.now() / 1000))
		const timestamp = pending ? (now > this.head.timestamp ? now : this.head.timestamp + 1n) : this.head.timestamp
		this.evm.setBlock({ number: this.head.number + (pending ? 1n : 0n), timestamp, baseFee: this.baseFee, gasLimit: this.gasLimit, chainId: this.chainId, coinbase: ZERO })
		return timestamp
	}
	mine() { const b = this.#push(this.#env(true), []); this.nextTimestamp = undefined; return b }

	send({ from, to, data = new Uint8Array(0), value = 0n, gas = this.gasLimit, gasPrice = this.baseFee, nonce }) {
		if (gas > this.gasLimit) throw new RpcError(-32000, "gas limit is higher than the block gas limit")
		if (gasPrice < this.baseFee) throw new RpcError(-32000, "max fee per gas less than block base fee")
		const expected = this.evm.account(from).nonce
		if (nonce !== undefined && nonce !== expected) throw new RpcError(-32000, `nonce mismatch: expected ${expected}, got ${nonce}`)
		const timestamp = this.#env(true)
		const r = this.evm.transact({ from, to, data, value, gas, gasPrice })
		const hash = hex(keccak256(Buffer.concat([bytes(from), word(expected), bytes(to ?? "0x"), word(value), data])))
		const block = this.#push(timestamp, [hash], r.gasUsed)
		this.nextTimestamp = undefined
		this.txs.set(hash, { hash, from: from.toLowerCase(), to: to?.toLowerCase() ?? null, data, value, gas, gasPrice, nonce: expected, block, result: r })
		return { hash, ...r }
	}
	call({ from = ZERO, to, data, value = 0n, gas = this.gasLimit }) {
		this.#env(false)
		return this.evm.transact({ from, to, data, value, gas, call: true })
	}
	estimate(tx) {
		const top = this.call(tx)
		if (!top.success) return { failed: top }
		let lo = top.gasUsed - 1n, hi = tx.gas ?? this.gasLimit
		const fits = (gas) => {
			try { return this.call({ ...tx, gas }).success } catch (e) { if (e instanceof InvalidTransactionError) return false; throw e }
		}
		// 63/64 forwarding means gasUsed may not be enough as a limit: search for the least that is.
		for (let probe = top.gasUsed; probe < hi; probe += (probe >> 6n) + 2300n) { if (fits(probe)) { hi = probe; break } lo = probe }
		while (hi - lo > 1n) { const mid = (lo + hi) >> 1n; if (fits(mid)) hi = mid; else lo = mid }
		return { gas: hi }
	}
	snapshot() {
		this.snapshots.push({ state: this.evm.snapshot(), blocks: this.blocks.length, txs: this.txs.size })
		return this.snapshots.length
	}
	revert(id) {
		if (id < 1 || id > this.snapshots.length) return false
		while (this.snapshots.length > id) { this.snapshots.pop(); this.evm.release() }
		const s = this.snapshots.pop()
		this.evm.revert(s.state)
		for (const b of this.blocks.splice(s.blocks)) for (const h of b.txs) this.txs.delete(h)
		return true
	}
	explain(result) { return explain(this.artifacts, result) }

	// ------------------------------------------------------------ JSON-RPC
	#latest(tag = "latest") {
		if (["latest", "pending", "safe", "finalized"].includes(tag)) return
		if (typeof tag === "string" && /^0x[0-9a-f]+$/i.test(tag) && BigInt(tag) === this.head.number) return
		throw new RpcError(-32004, "historical state is not supported by this prototype")
	}
	#tx(t) {
		for (const k of UNSUPPORTED) if (t[k]?.length) throw new RpcError(-32004, `${k} is not supported by this prototype`)
		const data = t.input ?? t.data
		return {
			...(t.from ? { from: t.from } : {}), ...(t.to ? { to: t.to } : {}),
			data: data ? bytes(data) : new Uint8Array(0),
			...(t.value !== undefined ? { value: BigInt(t.value) } : {}), ...(t.gas !== undefined ? { gas: BigInt(t.gas) } : {}),
		}
	}
	#failed(r) {
		return new RpcError(r.error === "revert" ? 3 : -32003, r.error === "revert" ? `execution reverted${this.explain(r).slice(6)}` : `execution failed: ${this.explain(r)}`, hex(r.output))
	}
	#logs(t) {
		return t.result.logs.map((l, i) => ({ ...l, blockNumber: q(t.block.number), blockHash: t.block.hash, transactionHash: t.hash, transactionIndex: "0x0", logIndex: q(i), removed: false }))
	}
	#receipt(t) {
		const r = t.result
		return {
			transactionHash: t.hash, transactionIndex: "0x0", blockHash: t.block.hash, blockNumber: q(t.block.number), from: t.from, to: t.to,
			cumulativeGasUsed: q(r.gasUsed), gasUsed: q(r.gasUsed), effectiveGasPrice: q(t.gasPrice), type: "0x0", status: r.success ? "0x1" : "0x0",
			contractAddress: t.to ? null : r.created, logs: this.#logs(t), logsBloom: `0x${"00".repeat(256)}`,
		}
	}
	#txView(t) {
		return { hash: t.hash, from: t.from, to: t.to, input: hex(t.data), value: q(t.value), gas: q(t.gas), gasPrice: q(t.gasPrice), nonce: q(t.nonce), blockHash: t.block.hash, blockNumber: q(t.block.number), transactionIndex: "0x0", type: "0x0", v: "0x0", r: "0x0", s: "0x0" }
	}
	#blockNumber(tag) { return tag === undefined || !/^0x/.test(tag) ? (tag === "earliest" ? 0n : this.head.number) : BigInt(tag) }

	rpc(method, p = []) {
		try {
			return this.#dispatch(method, p)
		} catch (e) {
			if (e instanceof InvalidTransactionError) throw new RpcError(-32000, e.message)
			if (e instanceof EngineLimitError) throw new RpcError(-32005, e.message)
			throw e
		}
	}
	#dispatch(method, p) {
		switch (method) {
			case "eth_chainId": return q(this.chainId)
			case "net_version": return String(this.chainId)
			case "web3_clientVersion": return "chop-port-4003/prototype"
			case "eth_blockNumber": return q(this.head.number)
			case "eth_accounts": return ACCOUNTS
			case "eth_gasPrice": return q(this.baseFee)
			case "eth_maxPriorityFeePerGas": return "0x0"
			case "eth_getBalance": this.#latest(p[1]); return q(this.evm.account(p[0]).balance)
			case "eth_getTransactionCount": this.#latest(p[1]); return q(this.evm.account(p[0]).nonce)
			case "eth_getCode": this.#latest(p[1]); return hex(this.evm.account(p[0]).code)
			case "eth_getStorageAt": this.#latest(p[2]); return hex(word(this.evm.storage(p[0], BigInt(p[1]))))
			case "eth_call": {
				this.#latest(p[1])
				if (p[2] || p[3]) throw new RpcError(-32004, "state and block overrides are not supported by this prototype")
				const r = this.call(this.#tx(p[0]))
				if (!r.success) throw this.#failed(r)
				return hex(r.output)
			}
			case "eth_estimateGas": {
				this.#latest(p[1])
				const r = this.estimate(this.#tx(p[0]))
				if (r.failed) throw this.#failed(r.failed)
				return q(r.gas)
			}
			case "eth_sendTransaction": {
				const t = p[0], price = t.maxFeePerGas ?? t.gasPrice
				if (!ACCOUNTS.includes(t.from?.toLowerCase())) throw new RpcError(-32000, "no unlocked account for the sender")
				return this.send({
					...this.#tx(t), ...(t.nonce !== undefined ? { nonce: BigInt(t.nonce) } : {}),
					...(price !== undefined ? { gasPrice: t.maxFeePerGas ? [BigInt(price), this.baseFee + BigInt(t.maxPriorityFeePerGas ?? 0)].reduce((a, b) => (a < b ? a : b)) : BigInt(price) } : {}),
				}).hash
			}
			case "eth_getTransactionReceipt": { const t = this.txs.get(p[0]); return t ? this.#receipt(t) : null }
			case "eth_getTransactionByHash": { const t = this.txs.get(p[0]); return t ? this.#txView(t) : null }
			case "eth_getBlockByNumber": {
				const b = this.blocks[Number(this.#blockNumber(p[0]))]
				return b ? { number: q(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: q(b.timestamp), gasUsed: q(b.gasUsed), gasLimit: q(this.gasLimit), baseFeePerGas: q(this.baseFee), miner: ZERO, difficulty: "0x0", extraData: "0x", transactions: p[1] ? b.txs.map((h) => this.#txView(this.txs.get(h))) : b.txs } : null
			}
			case "eth_getLogs": {
				const f = p[0] ?? {}, from = this.#blockNumber(f.fromBlock), to = this.#blockNumber(f.toBlock)
				const any = (want, got) => want == null || [want].flat().some((w) => w.toLowerCase() === got?.toLowerCase())
				const out = []
				for (let n = from; n <= to && n <= this.head.number; n++) for (const h of this.blocks[Number(n)].txs)
					for (const l of this.#logs(this.txs.get(h))) if (any(f.address, l.address) && (f.topics ?? []).every((t, i) => (t === null ? l.topics.length > i : any(t, l.topics[i])))) out.push(l)
				return out
			}
			case "evm_snapshot": return q(this.snapshot())
			case "evm_revert": return this.revert(Number(p[0]))
			case "evm_mine": case "anvil_mine": this.mine(); return "0x0"
			case "evm_setNextBlockTimestamp": this.nextTimestamp = BigInt(p[0]); return null
			case "anvil_setBalance": this.evm.setBalance(p[0], BigInt(p[1])); return null
			case "anvil_setNonce": this.evm.setNonce(p[0], BigInt(p[1])); return null
			case "anvil_setCode": this.evm.setCode(p[0], bytes(p[1])); return null
			case "anvil_setStorageAt": this.evm.setStorage(p[0], BigInt(p[1]), BigInt(p[2])); return true
			default: throw new RpcError(-32601, `method not found: ${method}`)
		}
	}
}
