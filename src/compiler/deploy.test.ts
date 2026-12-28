import { afterEach, describe, expect, it, vi } from "vitest"
import type { CompiledContract } from "./compile.js"
import { deployContract, localRpcUrl } from "./deploy.js"

const url = new URL("http://127.0.0.1:8545")
const account = `0x${"a1".repeat(20)}`
const otherAccount = `0x${"b2".repeat(20)}`
const txHash = `0x${"cd".repeat(32)}`

const contract = (overrides: Partial<CompiledContract> = {}): CompiledContract => ({
	name: "Counter",
	abi: [],
	bytecode: "0x6001600055",
	deployedBytecode: "0x00",
	...overrides,
})

const result = (value: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result: value })

/** Replace fetch with an ordered list of replies. An unexpected extra request rejects. */
const stubRpc = (...replies: readonly Response[]) => {
	const queue = [...replies]
	const requests: { url: string; method: string; params: unknown; redirect: string | undefined }[] = []
	vi.stubGlobal("fetch", async (target: URL, init: RequestInit) => {
		const { method, params } = JSON.parse(String(init.body)) as { method: string; params: unknown }
		requests.push({ url: target.href, method, params, redirect: init.redirect })
		const reply = queue.shift()
		if (!reply) throw new Error(`Unexpected RPC request: ${method}`)
		return reply
	})
	return requests
}

afterEach(() => {
	vi.unstubAllGlobals()
})

describe("localRpcUrl", () => {
	it.each([
		["http://localhost:8545", "localhost"],
		["https://127.0.0.1:8545/rpc", "127.0.0.1"],
		["http://[::1]:8545", "[::1]"],
		["http://2130706433:8545", "127.0.0.1"],
	])("accepts loopback endpoint %s", (value, hostname) => {
		expect(localRpcUrl(value).hostname).toBe(hostname)
	})

	it.each([
		["a remote host", "https://rpc.example.test"],
		["a loopback prefix on a remote domain", "http://127.0.0.1.example.test:8545"],
		["a localhost subdomain", "http://localhost.example.test:8545"],
		["the unspecified address", "http://0.0.0.0:8545"],
		["a loopback name in the username", "http://localhost@example.test:8545"],
		["a username", "http://user@localhost:8545"],
		["a password without a username", "http://:pass@localhost:8545"],
		["a websocket endpoint", "ws://localhost:8545"],
	])("rejects %s", (_label, value) => {
		expect(() => localRpcUrl(value)).toThrow("Deployment requires an HTTP(S) loopback RPC URL")
	})

	it("rejects text that is not a URL", () => {
		expect(() => localRpcUrl("8545")).toThrow(TypeError)
	})
})

describe("deployContract", () => {
	it("sends the bytecode from the first unlocked account", async () => {
		const requests = stubRpc(result([account, otherAccount]), result(txHash))
		await expect(deployContract(url, contract())).resolves.toBe(txHash)
		expect(requests).toEqual([
			{ url: url.href, method: "eth_accounts", params: [], redirect: "error" },
			{
				url: url.href,
				method: "eth_sendTransaction",
				params: [{ from: account, data: "0x6001600055" }],
				redirect: "error",
			},
		])
	})

	it("uses an explicit sender without querying accounts", async () => {
		const requests = stubRpc(result(txHash))
		await expect(deployContract(url, contract(), otherAccount)).resolves.toBe(txHash)
		expect(requests.map(({ method, params }) => ({ method, params }))).toEqual([
			{ method: "eth_sendTransaction", params: [{ from: otherAccount, data: "0x6001600055" }] },
		])
	})

	it.each([
		["empty bytecode from an interface", "0x"],
		["an unlinked library placeholder", `0x6001__$${"0".repeat(34)}$__6002`],
		["an odd number of digits", "0x600"],
		["a missing prefix", "6001"],
	])("rejects %s before any request", async (_label, bytecode) => {
		const requests = stubRpc()
		await expect(deployContract(url, contract({ bytecode }))).rejects.toThrow("no deployable bytecode")
		expect(requests).toEqual([])
	})

	it("rejects constructor arguments before any request", async () => {
		const requests = stubRpc()
		const abi = [{ type: "constructor", inputs: [{ name: "owner", type: "address" }] }]
		await expect(deployContract(url, contract({ abi }))).rejects.toThrow("constructors without arguments")
		expect(requests).toEqual([])
	})

	it("allows an empty constructor alongside functions that take arguments", async () => {
		stubRpc(result([account]), result(txHash))
		const abi = [
			{ type: "constructor", inputs: [] },
			{ type: "function", name: "set", inputs: [{ name: "value", type: "uint256" }] },
		]
		await expect(deployContract(url, contract({ abi }))).resolves.toBe(txHash)
	})

	it.each([
		["no accounts", []],
		["a null result", null],
		["a non-string account", [42]],
		["a truncated account", ["0xa1"]],
	])("does not send a transaction when the node returns %s", async (_label, accounts) => {
		const requests = stubRpc(result(accounts))
		await expect(deployContract(url, contract())).rejects.toThrow("unlocked devnet account")
		expect(requests.map(({ method }) => method)).toEqual(["eth_accounts"])
	})

	it("rejects a malformed explicit sender before any request", async () => {
		const requests = stubRpc()
		await expect(deployContract(url, contract(), "0x1234")).rejects.toThrow("unlocked devnet account")
		expect(requests).toEqual([])
	})

	it.each([
		["an HTTP failure", () => new Response("busy", { status: 503 }), "RPC returned HTTP 503"],
		[
			"a node error",
			() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "out of gas" } }),
			"out of gas",
		],
		[
			"a node error with an empty message",
			() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "" } }),
			"RPC request failed",
		],
		["a null hash", () => result(null), "did not return a deployment transaction hash"],
		["a truncated hash", () => result("0xcd"), "did not return a deployment transaction hash"],
	])("reports %s from the deployment request", async (_label, reply, message) => {
		stubRpc(result([account]), reply())
		await expect(deployContract(url, contract())).rejects.toThrow(message)
	})

	it.each([
		["an error without a response envelope", { error: { code: -32000, message: "out of gas" } }],
		["a bare error code", { error: { code: -32000 } }],
		["a missing error message", { jsonrpc: "2.0", id: 1, error: { code: -32000 } }],
		["a mismatched response ID", { jsonrpc: "2.0", id: 2, error: { code: -32000, message: "out of gas" } }],
	])("rejects %s before reporting a node error", async (_label, reply) => {
		stubRpc(result([account]), Response.json(reply))
		await expect(deployContract(url, contract())).rejects.toThrow("Malformed JSON-RPC response")
	})
})
