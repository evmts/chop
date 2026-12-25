// Shared by the comparisons: call encoding, JSON-RPC over HTTP, child processes.
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { keccak256, hex, word } from "./evm.mjs"

export const selector = (sig) => Buffer.from(keccak256(Buffer.from(sig))).subarray(0, 4)
/** Static arguments only: bigint, number, or 0x-prefixed hex up to 32 bytes. */
export const encode = (sig, args = []) => hex(Buffer.concat([selector(sig), ...args.map((a) => word(BigInt.asUintN(256, BigInt(a))))]))
export const freePort = () => new Promise((ok) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)) }) })

export const client = (url) => {
	let id = 0
	const post = async (body) => (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()
	const rpc = async (method, ...params) => {
		const r = await post({ jsonrpc: "2.0", id: ++id, method, params })
		if (r.error) throw Object.assign(new Error(r.error.message), r.error)
		return r.result
	}
	rpc.batch = async (calls) => (await post(calls.map(([method, ...params], i) => ({ jsonrpc: "2.0", id: i, method, params })))).sort((a, b) => a.id - b.id)
	return rpc
}
/** Start a node process and wait until it answers; returns { rpc, url, readyMs, stop, pid }. */
export const start = async (command, args, port, env = {}) => {
	const url = `http://127.0.0.1:${port}`
	const t0 = performance.now()
	const child = spawn(command, args, { stdio: "ignore", env: { ...process.env, ...env } })
	let failed
	child.on("error", (e) => { failed = e })
	child.on("exit", (code) => { failed ??= new Error(`${command} exited with ${code}`) })
	const rpc = client(url)
	for (;;) {
		if (failed) throw failed
		try { await rpc("eth_chainId"); break } catch { await new Promise((r) => setTimeout(r, 5)) }
		if (performance.now() - t0 > 30_000) { child.kill(); throw new Error(`${command} did not start`) }
	}
	return { rpc, url, pid: child.pid, readyMs: performance.now() - t0, stop: () => new Promise((ok) => { child.once("exit", ok); child.kill() }) }
}
