import { execFileSync, spawn } from "node:child_process"
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { expect, it } from "vitest"

const cli = resolve("dist/bin/chop.js")
const preamble = "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\n"
const counter = `${preamble} contract Counter { uint public count = 42; }`

const start = (command: string, args: readonly string[]) => {
	const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] })
	let stdout = ""
	let stderr = ""
	let launchError: Error | undefined
	child.stdout.setEncoding("utf8").on("data", (text: string) => {
		stdout += text
	})
	child.stderr.setEncoding("utf8").on("data", (text: string) => {
		stderr += text
	})
	child.on("error", (error) => {
		launchError = error
	})
	const ended = new Promise<void>((done) => child.once("close", () => done()))
	return {
		stdout: () => stdout,
		stderr: () => stderr,
		waitFor: async (pattern: RegExp, read = () => stdout) => {
			await expect
				.poll(
					() => {
						if (launchError) throw launchError
						if (child.exitCode !== null) throw new Error(`Process exited ${child.exitCode}: ${stderr}`)
						return read().match(pattern)
					},
					{ timeout: 12_000 },
				)
				.not.toBeNull()
			return read().match(pattern)
		},
		stop: async () => {
			child.kill("SIGTERM")
			await ended
		},
	}
}

const rpc = async (url: string, method: string, params: readonly unknown[] = []): Promise<unknown> => {
	const response = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	})
	expect(response.ok).toBe(true)
	const body = (await response.json()) as { result?: unknown; error?: unknown }
	expect(body.error).toBeUndefined()
	return body.result
}

it("packs the CLI and MCP binaries and serves MCP over stdio", async () => {
	const result = JSON.parse(
		execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
			encoding: "utf8",
		}),
	) as Record<string, { files: { path: string; mode: number }[] }>
	// npm 12 keys entries by package name. Older npm versions return an array.
	const packages = Object.values(result)
	expect(packages).toHaveLength(1)
	const [pack] = packages
	for (const file of ["dist/bin/chop.js", "dist/bin/chop-mcp.js"]) {
		const packed = pack?.files.find(({ path }) => path === file)
		expect(packed?.mode && packed.mode & 0o111).toBeTruthy()
	}
	expect(execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" })).toMatch(/^\d+\.\d+\.\d+/)
	const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/bin/chop-mcp.js")] })
	const client = new Client({ name: "chop-e2e", version: "1.0.0" })
	try {
		await client.connect(transport)
		expect((await client.listTools()).tools.map(({ name }) => name)).toContain("keccak256")
		const text = async (name: string, args: Record<string, unknown> = {}) => {
			const reply = await client.callTool({ name, arguments: args })
			expect(reply.isError).not.toBe(true)
			return (reply.content as { text: string }[])[0]!.text
		}
		const [from] = JSON.parse(await text("eth_accounts"))
		const hash = await text("eth_sendTransaction", { from, input: "0x60016000f3" })
		const receipt = JSON.parse(await text("eth_getTransactionReceipt", { hash }))
		expect(receipt).toMatchObject({ status: 1, transactionHash: hash })
		expect(await text("eth_getCode", { address: receipt.contractAddress })).toBe("0x00")
		expect(JSON.parse(await text("eth_getTransactionByHash", { hash }))).toMatchObject({ hash, from })
	} finally {
		await client.close()
	}
})

it("runs the packaged local RPC server on a dynamic port", { timeout: 20_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		expect(await rpc(url, "eth_chainId")).toBe("0x7a69")
		expect(await rpc(url, "eth_accounts")).toHaveLength(1)
		const target = `0x${"ab".repeat(20)}`
		const args = [cli, "call", "--to", target, "--rpc-url", url]
		for (const [prefix, result] of [
			["60006000", "0x"],
			["602a6000526001601f", "0x2a"],
		]) {
			await rpc(url, "anvil_setCode", [target, `0x${prefix}fd`])
			expect(() => execFileSync(process.execPath, args, { stdio: "pipe" })).toThrow()
			await rpc(url, "anvil_setCode", [target, `0x${prefix}f3`])
			expect(execFileSync(process.execPath, args, { encoding: "utf8" }).trim()).toBe(result)
		}
		const blocked = await fetch(url, {
			method: "POST",
			headers: { Origin: "https://example.com" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_accounts" }),
		})
		expect(blocked.status).toBe(403)
		const oversized = await fetch(url, { method: "POST", body: " ".repeat(1024 * 1024 + 1) })
		expect(oversized.status).toBe(413)

		// Contract deployment, state mutation, eth_call read, and revert over packaged chop node HTTP RPC
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		// Increment slot 0, emit LOG1 with topic 9, then revert if calldata is non-empty.
		const runtime = "600054600101600055600960006000a136601557005b60006000fd"
		const init = `0x602a600055601b6011600039601b6000f3${runtime}`
		const slot0 = `0x${"00".repeat(32)}`

		const deployHash = await rpc(url, "eth_sendTransaction", [{ from, data: init }])
		const deployReceipt = (await rpc(url, "eth_getTransactionReceipt", [deployHash])) as {
			status: string
			contractAddress: string
		}
		expect(deployReceipt.status).toBe("0x1")
		expect(deployReceipt.contractAddress).toMatch(/^0x[0-9a-f]{40}$/)
		expect(await rpc(url, "eth_getCode", [deployReceipt.contractAddress, "latest"])).toBe(`0x${runtime}`)
		expect(await rpc(url, "eth_getStorageAt", [deployReceipt.contractAddress, slot0, "latest"])).toBe(
			`0x${(42).toString(16).padStart(64, "0")}`,
		)

		// State-mutating call increments slot 0 to 43
		const incHash = await rpc(url, "eth_sendTransaction", [{ from, to: deployReceipt.contractAddress, data: "0x" }])
		const event = {
			address: deployReceipt.contractAddress,
			transactionHash: incHash,
			topics: [`0x${"0".repeat(63)}9`],
			logIndex: "0x0",
			data: "0x",
		}
		expect(await rpc(url, "eth_getTransactionReceipt", [incHash])).toMatchObject({ status: "0x1", logs: [event] })
		expect(await rpc(url, "eth_getStorageAt", [deployReceipt.contractAddress, slot0, "latest"])).toBe(
			`0x${(43).toString(16).padStart(64, "0")}`,
		)

		// Reverting call (non-empty calldata) fails with status 0x0 and leaves slot 0 at 43
		const revHash = await rpc(url, "eth_sendTransaction", [{ from, to: deployReceipt.contractAddress, data: "0x01" }])
		expect(await rpc(url, "eth_getTransactionReceipt", [revHash])).toMatchObject({ status: "0x0", logs: [] })
		expect(
			await rpc(url, "eth_getLogs", [{ fromBlock: "earliest", address: deployReceipt.contractAddress }]),
		).toMatchObject([event])
		expect(await rpc(url, "eth_getStorageAt", [deployReceipt.contractAddress, slot0, "latest"])).toBe(
			`0x${(43).toString(16).padStart(64, "0")}`,
		)
	} finally {
		await node.stop()
	}
})

it("recompiles imported files and deploys each successful compile to Anvil", { timeout: 45_000 }, async () => {
	const scratch = await mkdtemp(join(tmpdir(), "chop-e2e-"))
	const entry = join(scratch, "Counter.sol")
	const base = join(scratch, "Base.sol")
	const replacement = join(scratch, ".replace")
	const anvil = start("anvil", ["--port", "0", "--accounts", "1"])
	try {
		const listen = (await anvil.waitFor(/Listening on (127\.0\.0\.1:\d+)/))?.[1]
		const url = `http://${listen}`
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		await writeFile(entry, counter.replace("contract Counter", 'import "./Base.sol"; contract Counter is Base'))
		await writeFile(base, `${preamble} contract Base {}`)
		const compiler = start(process.execPath, [
			cli,
			"compile",
			entry,
			"--format",
			"json",
			"--watch",
			"--deploy",
			url,
			"--from",
			String(from),
		])
		try {
			await compiler.waitFor(/Deployment submitted: 0x[0-9a-f]{64}/, compiler.stderr)
			const initialHash = compiler.stderr().match(/Deployment submitted: (0x[0-9a-f]{64})/)?.[1]
			const receipt = (await rpc(url, "eth_getTransactionReceipt", [initialHash])) as {
				status: string
				contractAddress: string
			}
			expect(receipt.status).toBe("0x1")
			expect(await rpc(url, "eth_getCode", [receipt.contractAddress, "latest"])).toMatch(/^0x[0-9a-f]+$/)
			expect(JSON.parse(compiler.stdout().trim()).contracts[0].abi[0].name).toBe("count")

			await writeFile(replacement, `${preamble} contract Base { uint public extra = 7; }`)
			await rename(replacement, base)
			await compiler.waitFor(/Deployment submitted:[\s\S]*Deployment submitted:/, compiler.stderr)
			const [first, second] = [...compiler.stderr().matchAll(/Deployment submitted: (0x[0-9a-f]{64})/g)]
			expect(first?.[1]).not.toBe(second?.[1])
			expect(await rpc(url, "eth_getTransactionReceipt", [second?.[1]])).toMatchObject({ status: "0x1" })
			expect(compiler.stdout()).toContain('"name":"extra"')
		} finally {
			await compiler.stop()
		}
	} finally {
		await anvil.stop()
		await rm(scratch, { recursive: true, force: true })
	}
})
