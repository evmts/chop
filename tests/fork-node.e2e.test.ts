import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { resolve } from "node:path"
import { promisify } from "node:util"
import { expect, it } from "vitest"

// Journey: `chop node` (upstream) <- loopback gateway <- `chop node --fork-url` <- packaged CLI and raw JSON-RPC.
// The gateway records what the fork asks for and can simulate an upstream outage. Nothing leaves 127.0.0.1.

const cli = resolve("dist/bin/chop.js")
const run = promisify(execFile)
const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

// Increment slot 0, emit LOG1 with topic 9, then revert if calldata is non-empty.
const runtime = "600054600101600055600960006000a136601557005b60006000fd"
// Store 42 in slot 0 and return the runtime.
const init = `0x602a600055601b6011600039601b6000f3${runtime}`

type Rpc = { method: string; params: unknown[] }
type Reply = { result?: unknown; error?: { code: number; message: string } }

const post = async (url: string, method: string, params: readonly unknown[] = []): Promise<Reply> => {
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
	const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body })
	return (await response.json()) as Reply
}

const rpc = async (url: string, method: string, params: readonly unknown[] = []): Promise<unknown> => {
	const reply = await post(url, method, params)
	expect(reply.error, `${method} failed`).toBeUndefined()
	return reply.result
}

const startNode = async (...args: readonly string[]) => {
	const child = spawn(process.execPath, [cli, "node", "--port", "0", "--accounts", "1", ...args], {
		stdio: ["ignore", "pipe", "pipe"],
	})
	const closed = once(child, "close")
	let output = ""
	for (const stream of [child.stdout, child.stderr]) {
		stream.setEncoding("utf8").on("data", (text: string) => {
			output += text
		})
	}
	const stop = async () => {
		child.kill("SIGTERM")
		await closed
	}
	try {
		await expect.poll(() => child.exitCode ?? output, { timeout: 15_000 }).toMatch(/Listening on http:\S+/)
	} catch (error) {
		await stop()
		throw new Error(`chop node did not start: ${output}`, { cause: error })
	}
	return { url: String(output.match(/Listening on (http:\S+)/)?.[1]), running: () => child.exitCode === null, stop }
}

const startGateway = async (target: string) => {
	const calls: Rpc[] = []
	const state = { online: true, rejected: 0 }
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = []
		for await (const chunk of req) chunks.push(chunk as Buffer)
		if (!state.online) {
			state.rejected++
			res.writeHead(503).end()
			return
		}
		const body = Buffer.concat(chunks).toString("utf8")
		calls.push(...[JSON.parse(body) as Rpc | Rpc[]].flat())
		const upstream = await fetch(target, { method: "POST", body })
		res.writeHead(upstream.status, { "Content-Type": "application/json" }).end(await upstream.text())
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const stop = async () => {
		server.closeAllConnections()
		server.close()
		await once(server, "close")
	}
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, state, stop }
}

it(
	"forks a packaged node, isolates its writes, and recovers from an upstream outage",
	{ timeout: 60_000 },
	async () => {
		const cleanup: (() => Promise<void>)[] = []
		try {
			const upstream = await startNode("--chain-id", "1")
			cleanup.push(upstream.stop)
			const [from] = (await rpc(upstream.url, "eth_accounts")) as [string]
			const deploy = async () => {
				const hash = await rpc(upstream.url, "eth_sendTransaction", [{ from, data: init }])
				const receipt = (await rpc(upstream.url, "eth_getTransactionReceipt", [hash])) as { contractAddress: string }
				return receipt.contractAddress
			}
			const used = await deploy()
			// Not read through the fork until the outage, so the fork cannot have it cached.
			const untouched = await deploy()
			expect(await rpc(upstream.url, "eth_blockNumber")).toBe("0x2")

			const gateway = await startGateway(upstream.url)
			cleanup.push(gateway.stop)
			const fork = await startNode("--fork-url", gateway.url, "--fork-block-number", "2")
			cleanup.push(fork.stop)
			expect(await rpc(fork.url, "eth_chainId")).toBe("0x1")
			expect(await rpc(fork.url, "anvil_nodeInfo")).toMatchObject({ forkConfig: { forkUrl: gateway.url } })
			const override = await startNode("--fork-url", gateway.url, "--fork-block-number", "2", "--chain-id", "999")
			cleanup.push(override.stop)
			expect(await rpc(override.url, "eth_chainId")).toBe("0x3e7")

			const slot = (url: string, address: string) => rpc(url, "eth_getStorageAt", [address, word(0), "latest"])
			const nonce = () => rpc(fork.url, "eth_getTransactionCount", [from, "latest"])
			const increment = async (url: string, to: string) => {
				const hash = await rpc(url, "eth_sendTransaction", [{ from, to, data: "0x" }])
				return rpc(url, "eth_getTransactionReceipt", [hash])
			}
			const cliStorage = async (address: string) =>
				(await run(process.execPath, [cli, "storage", "--rpc-url", fork.url, address, word(0)])).stdout.trim()

			// The packaged CLI reads upstream state through the fork.
			expect(await cliStorage(used)).toBe(word(42))
			expect(await rpc(fork.url, "eth_getCode", [used, "latest"])).toBe(`0x${runtime}`)

			// Writes execute upstream bytecode on the fork only, and revert falls back to forked state.
			const snapshot = await rpc(fork.url, "evm_snapshot")
			const logs = [{ address: used, topics: [word(9)] }]
			expect(await increment(fork.url, used)).toMatchObject({ status: "0x1", logs })
			expect(await increment(fork.url, used)).toMatchObject({ status: "0x1", logs })
			expect(await cliStorage(used)).toBe(word(44))
			const localState = await rpc(fork.url, "anvil_dumpState")
			await rpc(override.url, "anvil_loadState", [localState])
			expect(await slot(override.url, used)).toBe(word(44))
			const balanceSnap = await rpc(override.url, "evm_snapshot")
			await rpc(override.url, "anvil_setBalance", [used, "0x7"])
			await rpc(override.url, "evm_revert", [balanceSnap])
			expect(await slot(override.url, used)).toBe(word(44))
			for (const [method, params] of [
				["anvil_setRpcUrl", [upstream.url]],
				["anvil_reset", [{ forking: { jsonRpcUrl: upstream.url, blockNumber: "0x1" } }]],
			] as const) {
				expect(await post(fork.url, method, params)).toHaveProperty("error")
				expect(await slot(fork.url, used)).toBe(word(44))
			}
			expect(await slot(upstream.url, used)).toBe(word(42))
			expect(await rpc(fork.url, "evm_revert", [snapshot])).toBe(true)
			expect(await slot(fork.url, used)).toBe(word(42))

			// Later upstream blocks do not change state the fork has already read.
			const upstreamSnap = await rpc(upstream.url, "evm_snapshot")
			await increment(upstream.url, used)
			await increment(upstream.url, untouched)
			expect(await slot(upstream.url, used)).toBe(word(43))
			expect(await slot(fork.url, used)).toBe(word(42))

			// Cold reads must fail explicitly when the upstream lacks historical state.
			expect(await post(fork.url, "eth_getStorageAt", [untouched, word(0), "latest"])).toHaveProperty("error")
			expect(await rpc(upstream.url, "evm_revert", [upstreamSnap])).toBe(true)

			// During an outage, known state is served and unknown state is an error, never a silent zero.
			gateway.state.online = false
			const nonceBefore = await nonce()
			expect(await slot(fork.url, used)).toBe(word(42))
			const failedRead = await post(fork.url, "eth_getStorageAt", [untouched, word(0), "latest"])
			expect(failedRead).toMatchObject({ error: { code: -32603 } })
			expect(failedRead).not.toHaveProperty("result")
			await expect(cliStorage(untouched)).rejects.toMatchObject({ code: 1 })
			const failedSend = await post(fork.url, "eth_sendTransaction", [{ from, to: untouched, data: "0x" }])
			expect(failedSend).toMatchObject({ error: { code: -32603 } })
			expect(gateway.state.rejected).toBeGreaterThan(0)
			expect(fork.running()).toBe(true)
			// The failed transaction must not consume the sender's nonce.
			expect(await nonce()).toBe(nonceBefore)

			// The same process recovers without a restart, and failed reads were not cached.
			gateway.state.online = true
			expect(await cliStorage(untouched)).toBe(word(42))
			expect(await increment(fork.url, untouched)).toMatchObject({ status: "0x1", logs: [{ address: untouched }] })
			expect(await slot(fork.url, untouched)).toBe(word(43))
			expect(await slot(upstream.url, untouched)).toBe(word(42))

			await run(process.execPath, [
				cli,
				"logs",
				"--rpc-url",
				gateway.url,
				"--topic",
				word(9),
				"--topic",
				word(10),
				"--from-block",
				"10",
				"--to-block",
				"20",
			])
			expect(gateway.calls.at(-1)).toMatchObject({
				method: "eth_getLogs",
				params: [{ fromBlock: "0xa", toBlock: "0x14", topics: [word(9), word(10)] }],
			})

			// Every state read that reached the upstream was pinned to the fork block, and no write was forwarded.
			const reads = gateway.calls.filter(({ method }) => method.startsWith("eth_get") && method !== "eth_getLogs")
			expect(reads.length).toBeGreaterThan(0)
			expect(new Set(reads.map(({ params }) => params.at(-1)))).toEqual(new Set(["0x2"]))
			expect(gateway.calls.map(({ method }) => method)).not.toContain("eth_sendTransaction")
		} finally {
			for (const stop of cleanup.reverse()) await stop()
		}
	},
)
