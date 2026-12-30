import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { VERSION } from "../cli/version.js"
import { HttpTransportService } from "../node/fork/http-transport.js"
import { TevmNode } from "../node/index.js"
import { createRuntime } from "./runtime.js"
import { createServer } from "./server.js"

describe("MCP Server", () => {
	const setupClient = async (nodeLayer?: Parameters<typeof createRuntime>[0]) => {
		const runtime = createRuntime(nodeLayer)
		const server = createServer(runtime)
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
		await server.connect(serverTransport)
		const client = new Client({ name: "test-client", version: "1.0.0" })
		await client.connect(clientTransport)
		return { client, server, runtime }
	}

	it("returns server info with correct name and version", async () => {
		const { client } = await setupClient()
		const info = client.getServerVersion()
		expect(info).toBeDefined()
		expect(info?.name).toBe("chop")
		expect(info?.version).toBe(VERSION)
	})

	it("reports tool capabilities", async () => {
		const { client } = await setupClient()
		const caps = client.getServerCapabilities()
		expect(caps).toBeDefined()
	})

	it("exposes tools capability when tools are registered", async () => {
		const { client } = await setupClient()
		const caps = client.getServerCapabilities()
		expect(caps?.tools).toBeDefined()
	})

	it("lists all registered tools", async () => {
		const { client } = await setupClient()
		const { tools } = await client.listTools()
		expect(tools.length).toBeGreaterThan(0)
		// Verify a few key tools exist
		const names = tools.map((t) => t.name)
		expect(names).toContain("keccak256")
		expect(names).toContain("from_wei")
		expect(names).toContain("abi_encode")
		expect(names).toContain("to_checksum")
		expect(names).toContain("disassemble")
		expect(names).toContain("eth_call")
		expect(names).toContain("eth_blockNumber")
		expect(names).toContain("anvil_mine")
	})

	it("keeps both fields when overlapping calls change one forked account", async ({ onTestFinished }) => {
		const later = <A>(value: A) => Effect.promise(() => new Promise<A>((resolve) => setImmediate(resolve, value)))
		// Upstream replies arrive on a later event-loop turn, so an unlocked call would write over the other one
		const slowUpstream = Layer.succeed(HttpTransportService, {
			request: () => later("0x0"),
			batchRequest: (calls) => later(calls.map((call) => (call.method === "eth_getCode" ? "0x" : "0x0"))),
		})
		const { client, server, runtime } = await setupClient(
			TevmNode.ForkTestWithTransport({ chainId: 1n, blockNumber: 100n }, slowUpstream),
		)
		onTestFinished(async () => {
			await client.close()
			await server.close()
			await runtime.dispose()
		})
		const address = `0x${"be".repeat(20)}`
		const call = async (name: string, args: Record<string, unknown>) =>
			(await client.callTool({ name, arguments: args })).content

		await Promise.all([
			call("anvil_setBalance", { address, balance: "0x5" }),
			call("anvil_setCode", { address, code: "0x6001" }),
		])
		expect(await call("eth_getBalance", { address })).toEqual([{ type: "text", text: "0x5 (5 wei)" }])
		expect(await call("eth_getCode", { address })).toEqual([{ type: "text", text: "0x6001" }])
	})

	it("mines every block requested by overlapping anvil_mine calls", async ({ onTestFinished }) => {
		const { client, server, runtime } = await setupClient()
		onTestFinished(async () => {
			await client.close()
			await server.close()
			await runtime.dispose()
		})
		const mine = () => client.callTool({ name: "anvil_mine", arguments: { blocks: 1000 } })
		await Promise.all([mine(), mine()])
		const { content } = await client.callTool({ name: "eth_blockNumber", arguments: {} })
		expect(content).toEqual([{ type: "text", text: "0x7d0" }])
	})

	it("lists all registered prompts", async () => {
		const { client } = await setupClient()
		const { prompts } = await client.listPrompts()
		const names = prompts.map((p) => p.name)
		expect(names).toContain("analyze-contract")
		expect(names).toContain("debug-tx")
		expect(names).toContain("inspect-storage")
		expect(names).toContain("setup-test-env")
	})

	it("returns messages for analyze-contract prompt", async () => {
		const { client } = await setupClient()
		const result = await client.getPrompt({
			name: "analyze-contract",
			arguments: { address: "0x0000000000000000000000000000000000000001" },
		})
		expect(result.messages.length).toBeGreaterThan(0)
		const lastMsg = result.messages[result.messages.length - 1]
		const content = lastMsg?.content as { type: string; text: string }
		expect(content.text).toContain("0x0000000000000000000000000000000000000001")
	})

	it("returns messages for setup-test-env prompt (no args)", async () => {
		const { client } = await setupClient()
		const result = await client.getPrompt({ name: "setup-test-env" })
		expect(result.messages.length).toBeGreaterThan(0)
	})
})
