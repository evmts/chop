import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cp, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const cli = resolve("dist/bin/chop.js")
const preamble = "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\n"
const counter = `${preamble} contract Counter { uint public count = 42; }`

const start = (command: string, args: readonly string[], env = process.env) => {
	const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] })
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
		waitFor: (pattern: RegExp, read = () => stdout) =>
			vi.waitFor(
				() => {
					if (launchError) throw launchError
					if (child.exitCode !== null) throw new Error(`Process exited ${child.exitCode}: ${stderr}`)
					const match = read().match(pattern)
					if (!match) throw new Error(`Timed out waiting for ${pattern}: ${stderr}`)
					return match
				},
				{ timeout: 12_000 },
			),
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

describe("balance during value transfer", () => {
	let node: ReturnType<typeof start>
	let url: string
	const from = `0x${"00".repeat(19)}bc`
	const to = `0x${"00".repeat(19)}ac`
	const third = `0x${"00".repeat(19)}cd`
	const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`
	const balance = async (a: string) => BigInt((await rpc(url, "eth_getBalance", [a, "latest"])) as string)
	const reader = (a: string) => `60${a.slice(-2)}31` // PUSH1 account, BALANCE
	const ret = "60005260206000f3"
	const tx = () => ({ from, to, value: "0x5", gas: "0x186a0" })
	const setup = async (code: string) => {
		await rpc(url, "anvil_setBalance", [to, "0x7"])
		await rpc(url, "anvil_setCode", [to, `0x${code}`])
	}
	const send = async () => {
		const hash = await rpc(url, "eth_sendTransaction", [tx()])
		return (await rpc(url, "eth_getTransactionReceipt", [hash])) as { status: string }
	}

	beforeAll(async () => {
		node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		url = `http://127.0.0.1:${port}`
		await rpc(url, "anvil_impersonateAccount", [from])
		await rpc(url, "anvil_setBalance", [from, "0x10000000000000000"])
	}, 20_000)

	afterAll(async () => {
		await node?.stop()
	})

	describe("SELFBALANCE", () => {
		it.each([
			["includes incoming value", "47", "0x5", 12n],
			["passes through a zero-value call", "47", "0x0", 7n],
			["sees the same credit twice", "474701", "0x5", 24n],
			["agrees with ADDRESS BALANCE", "47303114", "0x5", 1n],
			["keeps the value above 64 bits", "47", "0x10000000000000000", (1n << 64n) + 7n],
		] as const)("%s", async (_label, program, value, expected) => {
			await setup(program + ret)
			const before = await balance(from)
			expect(await rpc(url, "eth_call", [{ ...tx(), value }, "latest"])).toBe(word(expected))
			expect(await balance(to)).toBe(7n)
			expect(await balance(from)).toBe(before)
		})

		it("cancels a simulated transfer to self", async () => {
			await setup(`47${ret}`)
			expect(await rpc(url, "eth_call", [{ ...tx(), from: to }, "latest"])).toBe(word(7n))
		})

		it("traces the credited account without committing the transfer", async () => {
			await setup(`47${ret}`)
			expect(await rpc(url, "debug_traceCall", [tx(), "latest"])).toMatchObject({
				failed: false,
				returnValue: word(12n),
				structLogs: expect.arrayContaining([expect.objectContaining({ op: "SELFBALANCE" })]),
			})
			expect(await balance(to)).toBe(7n)
		})

		it("stores the post-transfer balance on success", async () => {
			await setup("4760035500")
			expect((await send()).status).toBe("0x1")
			expect(await rpc(url, "eth_getStorageAt", [to, "0x3", "latest"])).toBe(word(12n))
			expect(await balance(to)).toBe(12n)
		})

		it.each(["f3", "fd"])("replays a payment ending in %s with the original credit", async (exit) => {
			await setup(`475f5260205f${exit}`)
			const hash = await rpc(url, "eth_sendTransaction", [tx()])
			expect(await rpc(url, "debug_traceTransaction", [hash])).toMatchObject({
				failed: exit === "fd",
				returnValue: word(12n),
			})
			expect(await balance(to)).toBe(exit === "fd" ? 7n : 12n)
		})
	})

	it("eth_call credits the recipient before BALANCE", async () => {
		await setup(reader(to) + ret)
		expect(await rpc(url, "eth_call", [tx(), "latest"])).toBe(word(12n))
	})

	it("eth_call debits the sender before BALANCE", async () => {
		await setup(reader(from) + ret)
		const before = await balance(from)
		expect(await rpc(url, "eth_call", [tx(), "latest"])).toBe(word(before - 5n))
	})

	it("traces the temporary recipient balance", async () => {
		await setup(reader(to) + ret)
		expect(await rpc(url, "debug_traceCall", [tx(), "latest"])).toMatchObject({ failed: false, returnValue: word(12n) })
	})

	it("a second read sees one credit", async () => {
		await setup(`${reader(to) + reader(to)}01${ret}`)
		expect(await rpc(url, "eth_call", [tx(), "latest"])).toBe(word(24n))
	})

	it("does not change an unrelated balance", async () => {
		await rpc(url, "anvil_setBalance", [third, "0x2a"])
		await setup(reader(third) + ret)
		expect(await rpc(url, "eth_call", [tx(), "latest"])).toBe(word(42n))
	})

	it("does not persist simulated debits or credits", async () => {
		await setup(reader(to) + ret)
		const before = await balance(from)
		for (const method of ["eth_call", "eth_estimateGas", "debug_traceCall"]) {
			await rpc(url, method, [tx(), "latest"])
			expect(await balance(to)).toBe(7n)
			expect(await balance(from)).toBe(before)
		}
	})

	it("handles a self-call without a net transfer", async () => {
		await setup(reader(to) + ret)
		expect(await rpc(url, "eth_call", [{ ...tx(), from: to }, "latest"])).toBe(word(7n))
	})

	it("passes through a zero-value call", async () => {
		await setup(reader(to) + ret)
		expect(await rpc(url, "eth_call", [{ ...tx(), value: "0x0" }, "latest"])).toBe(word(7n))
	})

	it("persists the credited balance read by contract code exactly once", async () => {
		await setup(`${reader(to)}60005500`)
		expect((await send()).status).toBe("0x1")
		expect(await balance(to)).toBe(12n)
		expect(await rpc(url, "eth_getStorageAt", [to, "0x0", "latest"])).toBe(word(12n))
	})

	it("charges the up-front effective price while reading the sender", async () => {
		await setup(`${reader(from)}60025500`)
		const before = await balance(from)
		const hash = await rpc(url, "eth_sendTransaction", [{ ...tx(), gasPrice: "0x77359400" }])
		const receipt = await rpc(url, "eth_getTransactionReceipt", [hash])
		expect(receipt).toMatchObject({ status: "0x1", effectiveGasPrice: "0x77359400" })
		const expected = before - 5n - 100000n * 2000000000n
		expect(await rpc(url, "eth_getStorageAt", [to, "0x2", "latest"])).toBe(word(expected))
	})

	it("does not credit an already committed payment again on transaction replay", async () => {
		await setup(reader(to) + ret)
		const hash = await rpc(url, "eth_sendTransaction", [tx()])
		expect(await balance(to)).toBe(12n)
		expect(await rpc(url, "debug_traceTransaction", [hash])).toMatchObject({ failed: false, returnValue: word(12n) })
	})

	it.each(["f3", "fd"])("reconstructs balances during a mined transfer ending in %s", async (exit) => {
		await setup(`${reader(to)}600052${reader(from)}60205260406000${exit}`)
		const before = await balance(from)
		const hash = await rpc(url, "eth_sendTransaction", [{ ...tx(), gasPrice: "0x77359400" }])
		const expected = before - 5n - 100000n * 2000000000n
		expect(await rpc(url, "debug_traceTransaction", [hash])).toMatchObject({
			failed: exit === "fd",
			returnValue: word(12n) + word(expected).slice(2),
		})
		expect(await balance(to)).toBe(exit === "fd" ? 7n : 12n)
	})

	it.each(["eth_call", "debug_traceCall"])("reports an unfunded sender read via %s", async (method) => {
		await setup(reader(`0x${"00".repeat(20)}`) + ret)
		const response = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [{ to, value: "0x5" }, "latest"] }),
		})
		expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining("Insufficient balance") } })
		expect(await balance(to)).toBe(7n)
	})

	it("discards the temporary transfer on REVERT", async () => {
		await setup(`${reader(to)}60015560006000fd`)
		expect((await send()).status).toBe("0x0")
		expect(await balance(to)).toBe(7n)
		expect(await rpc(url, "eth_getStorageAt", [to, "0x1", "latest"])).toBe(word(0n))
	})
})

it("prints --version from dist without loading commands or Effect", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "chop-version-"))
	try {
		// A version query must work even when only the shipped files are present.
		await cp(resolve("dist"), join(scratch, "dist"), { recursive: true })
		await cp(resolve("package.json"), join(scratch, "package.json"))
		const { version } = JSON.parse(await readFile(join(scratch, "package.json"), "utf8")) as { version: string }
		const run = spawnSync(process.execPath, [join(scratch, "dist/bin/chop.js"), "--version"], {
			cwd: scratch,
			encoding: "utf8",
			timeout: 10_000,
		})
		expect(run.stderr).toBe("")
		expect(run.status).toBe(0)
		expect(run.stdout).toBe(`${version}\n\n`)
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
})

it("keeps help precedence when --version is combined with --help", () => {
	const help = execFileSync(process.execPath, [cli, "--version", "--help"], { encoding: "utf8" })
	expect(help).toContain("Ethereum Swiss Army knife")
})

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
	} finally {
		await client.close()
	}
})

it("delivers the replacement event after a snapshot rollback before the next poll", { timeout: 20_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		const emit = (topic: number) =>
			rpc(url, "eth_sendTransaction", [{ from, data: `0x60${topic.toString(16).padStart(2, "0")}60006000a100` }])
		await emit(7)
		const id = await rpc(url, "eth_newFilter", [{}])
		const poll = async () => {
			const logs = (await rpc(url, "eth_getFilterChanges", [id])) as { topics: string[] }[]
			return logs.map((log) => Number(log.topics[0]))
		}
		const snapshot = await rpc(url, "evm_snapshot")
		await emit(8)
		expect(await poll()).toEqual([8])
		expect(await rpc(url, "evm_revert", [snapshot])).toBe(true)
		await emit(9)
		expect(await poll()).toEqual([9])
		expect(await poll()).toEqual([])
		await emit(10)
		expect(await poll()).toEqual([10])
	} finally {
		await node.stop()
	}
})

it("keeps installed event filters inside their requested block ranges", { timeout: 20_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		// The constructor emits a single LOG1 and stops.
		const emit = () => rpc(url, "eth_sendTransaction", [{ from, data: "0x600960006000a100" }])
		const install = (fromBlock: string, toBlock: string) => rpc(url, "eth_newFilter", [{ fromBlock, toBlock }])
		const poll = async (id: unknown) => {
			const logs = (await rpc(url, "eth_getFilterChanges", [id])) as { transactionHash: string }[]
			return logs.map((log) => log.transactionHash)
		}
		const first = await emit()
		const onlyThird = await install("0x3", "0x3")
		const live = await install("earliest", "latest")
		const history = await install("0x1", "0x2")
		const second = await emit()
		expect(await poll(onlyThird)).toEqual([])
		expect(await poll(live)).toEqual([first, second])
		const third = await emit()
		const fourth = await emit()
		expect(await poll(onlyThird)).toEqual([third])
		expect(await poll(history)).toEqual([first, second])
		expect(await poll(live)).toEqual([third, fourth])
		for (const id of [onlyThird, live, history]) expect(await poll(id)).toEqual([])
	} finally {
		await node.stop()
	}
})

it.each([undefined, "1"])("RPC diagnostics with CHOP_RPC_LOG=%s", { timeout: 20_000 }, async (setting) => {
	const env = { ...process.env, CHOP_RPC_LOG: setting }
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"], env)
	try {
		const url = (await node.waitFor(/Listening on (http:\/\/127\.0\.0\.1:\d+)/))[1]
		const response = await fetch(`${url}/private-url`, {
			method: "POST",
			body: JSON.stringify([
				{ jsonrpc: "2.0", id: 1, method: "eth_chainId" },
				{ jsonrpc: "2.0", id: "private-id", method: "private-method", params: ["private-param"] },
			]),
		})
		expect(response.status).toBe(200)
		expect(await response.json()).toMatchObject([{ result: "0x7a69" }, { error: { code: -32601 } }])
		if (setting) await node.waitFor(/rpc\.complete.*\n/, node.stderr)
	} finally {
		await node.stop()
	}
	expect(node.stdout().includes("rpc.complete")).toBe(false)
	expect(node.stderr()).not.toMatch(/private-|Private Keys|0x[0-9a-f]{64}/i)
	const lines = node
		.stderr()
		.split("\n")
		.filter((line) => line.includes("rpc.complete"))
	const event = {
		event: "rpc.complete",
		status: 200,
		outcome: "rpc_error",
		calls: 2,
		errors: 1,
		durationMs: expect.any(Number),
	}
	expect(lines.map((line) => JSON.parse(line))).toEqual(setting ? [event] : [])
})

it("runs the packaged local RPC server on a dynamic port", { timeout: 20_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		expect(await rpc(url, "eth_chainId")).toBe("0x7a69")
		expect(await rpc(url, "eth_accounts")).toHaveLength(1)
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

describe("packaged node JSON-RPC calldata and storage", () => {
	type Receipt = { status: string; contractAddress: string; gasUsed: string; logs: unknown[] }

	const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`
	const calldata = "0x010203"
	const both = { data: calldata, input: calldata }

	// MSTORE(0, CALLDATASIZE) RETURN(0, 32)
	const sizeRuntime = "3660005260206000f3"
	// SSTORE(0, CALLDATASIZE) LOG1(0, 0, topic = CALLDATASIZE) STOP
	const recorderRuntime = "366000553660006000a100"
	// SSTORE(0, CALLDATASIZE), then REVERT(0, 0) if calldata is non-empty, otherwise STOP
	const guardRuntime = "3660005536600957005b60006000fd"

	// SSTORE(0, 42) CODECOPY(0, 0x11, size) RETURN(0, size)
	const initcode = (runtime: string) => {
		const size = (runtime.length / 2).toString(16).padStart(2, "0")
		return `0x602a60005560${size}601160003960${size}6000f3${runtime}`
	}

	let node: ReturnType<typeof start>
	let url: string
	let from: string | undefined
	let sizeReader: string

	const transact = async (tx: Record<string, unknown>) => {
		const hash = await rpc(url, "eth_sendTransaction", [{ from, ...tx }])
		return (await rpc(url, "eth_getTransactionReceipt", [hash])) as Receipt
	}
	// Fixtures deploy through legacy data, so an input regression fails only the tests that cover it.
	const deploy = async (runtime: string) => {
		const receipt = await transact({ data: initcode(runtime) })
		expect(receipt.status).toBe("0x1")
		return receipt.contractAddress
	}
	const slot0 = (address: string) => rpc(url, "eth_getStorageAt", [address, word(0), "latest"])
	const estimate = async (tx: Record<string, unknown>) =>
		BigInt((await rpc(url, "eth_estimateGas", [{ from, ...tx }])) as string)

	beforeAll(async () => {
		node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		url = `http://127.0.0.1:${port}`
		from = ((await rpc(url, "eth_accounts")) as string[])[0]
		sizeReader = await deploy(sizeRuntime)
	}, 20_000)

	afterAll(async () => {
		await node?.stop()
	})

	it("eth_sendTransaction deploys code and constructor storage from input only", async () => {
		const { status, contractAddress } = await transact({ input: initcode(sizeRuntime) })
		expect(status).toBe("0x1")
		expect(contractAddress).toMatch(/^0x[0-9a-f]{40}$/)
		expect(await rpc(url, "eth_getCode", [contractAddress, "latest"])).toBe(`0x${sizeRuntime}`)
		expect(await slot0(contractAddress)).toBe(word(42))
	})

	it.each([
		["input only", { input: calldata }],
		["legacy data only", { data: calldata }],
		["matching data and input", both],
	])("eth_call forwards %s", async (_name, fields) => {
		expect(await rpc(url, "eth_call", [{ to: sizeReader, ...fields }, "latest"])).toBe(word(3))
	})

	it.each([
		["least significant byte", "5f355f5360015ff3", `${"12".repeat(31)}34`, "34"],
		["clear middle byte", "365f5f375f60015360035ff3", "102030", "100030"],
		["gap before byte", "604260025360035ff3", "", "000042"],
		["unaligned byte", "60ff601f536002601ff3", "", "ff00"],
		["final memory byte", "60fe610fff536001610ffff3", "", "fe"],
		["shift right", "365f5f3760035f60015e60045ff3", "01020304", "01010203"],
		["shift left", "365f5f37600360015f5e60045ff3", "01020304", "02030404"],
		["extension by zeros", "365f5f3760045f60045e60046004f3", "ddaa", "ddaa0000"],
		["multiple words", "365f5f37365f60405e366040f3", "3e".repeat(33), "3e".repeat(33)],
		["read stored byte", "60cc602053600160205f5e60015ff3", "", "cc"],
	])("deployed memory moves %s", async (_label, runtime, input, expected) => {
		const to = await deploy(runtime)
		const params = { to, data: `0x${input}` }
		expect(await rpc(url, "eth_call", [params, "latest"])).toBe(`0x${expected}`)
		expect(await rpc(url, "debug_traceCall", [params, "latest", {}])).toMatchObject({
			failed: false,
			returnValue: `0x${expected}`,
		})
	})

	it.each([
		["PC", "58", 0],
		["PC", "62585b595058", 5],
		["PC", "600656fefefe5b58", 7],
		["MSIZE", "59", 0],
		["MSIZE", "5f60205359", 64],
		["MSIZE", "601f515059", 64],
		["MSIZE", "365f603f3759", 96],
		["MSIZE", "6002603f5f5e59", 96],
		["MSIZE", "60215f60403959", 128],
		["MSIZE", "60016060a059", 128],
		["MSIZE", "5f5f195f195e59", 0],
		["MSIZE", "5f6060525f515059", 128],
	] as const)("deployed %s for %s returns %i", async (op, program, expected) => {
		const to = await deploy(`${program}5f5260205ff3`)
		const params = { to, data: calldata }
		expect(await rpc(url, "eth_call", [params, "latest"])).toBe(word(expected))
		expect(await rpc(url, "debug_traceCall", [params, "latest", {}])).toMatchObject({
			failed: false,
			returnValue: word(expected),
			structLogs: expect.arrayContaining([expect.objectContaining({ op, pc: program.length / 2 - 1 })]),
		})
	})

	it.each([
		["MLOAD", "5f51", 6, 8],
		["MSTORE", "5f600152", 9, 14],
		["MSTORE8", "5f610fff53", 419, 424],
		["MCOPY", "6002603f5f5e", 15, 23],
		["CALLDATACOPY", "60215f5f37", 15, 22],
		["CODECOPY", "60215f604039", 21, 29],
		["LOG0", "60016060a0", 395, 401],
		["KECCAK256", "60215f20", 48, 53],
		["RETURN", "60215ff3", 6, 11],
		["MLOAD", "6102a151", 73, 76],
		["MSTORE8", "5f5f535f5f53", 3, 17],
	] as const)("bills memory expansion for deployed %s in %s", async (op, program, last, gas) => {
		const to = await deploy(program)
		const trace = (await rpc(url, "debug_traceCall", [{ to }, "latest", {}])) as {
			structLogs: { op: string; gasCost: string }[]
		}
		expect(trace.structLogs.at(-1)).toMatchObject({ op, gasCost: `0x${last.toString(16)}` })
		const receipt = await transact({ to })
		expect(receipt.status).toBe("0x1")
		expect(BigInt(receipt.gasUsed)).toBe(BigInt(21_000 + gas))
	})

	it.each([
		["", 0],
		["600150", 5],
		["5a50", 4],
		["5f5150", 10],
		["6002603f5f5e", 23],
		["60215f5f39", 22],
		["60215f5f37", 22],
		["5f610fff53", 424],
		["60016060a0", 401],
		["5850", 4],
		["6102a15150", 78],
	] as const)("deployed GAS after %s excludes intrinsic gas and opcode costs", async (prefix, spent) => {
		// GAS, PUSH0, SSTORE, STOP. Read the value saved by a mined transaction.
		const to = await deploy(`${prefix}5a5f5500`)
		const gas = 100_000
		const receipt = await transact({ to, gas: `0x${gas.toString(16)}` })
		expect(receipt.status).toBe("0x1")
		expect(await slot0(to)).toBe(word(gas - 21_000 - spent - 2))
	})

	it("writes a Solidity mapping entry using KECCAK256 over the key and slot", async () => {
		// MSTORE(0, 7), MSTORE(32, 3), SSTORE(keccak256(memory[0:64]), 99).
		const to = await deploy("60075f526003602052606360405f205500")
		const slot = "0xf2c49132ed1cee2a7e75bde50d332a2f81f1d01e5456d8a19d1df09bd561dbd2" // cast index uint256 7 3
		expect((await transact({ to })).status).toBe("0x1")
		expect(await rpc(url, "eth_getStorageAt", [to, slot, "latest"])).toBe(word(99))
		expect(await rpc(url, "eth_getStorageAt", [to, word(3), "latest"])).toBe(word(0))
	})

	describe("deployed EXP", () => {
		it.each([
			[0, 0n, 1n, 10],
			[0, 1n, 0n, 60],
			[3, 2n, 9n, 60],
			[10, 18n, 10n ** 18n, 60],
			[2, 255n, 1n << 255n, 60],
			[2, 256n, 0n, 110],
			[2, 65535n, 0n, 110],
			[2, 65536n, 0n, 160],
			[1, 1n << 248n, 1n, 1610],
			[0, (1n << 256n) - 1n, 0n, 1610],
		] as const)("raises %i to %s and charges by significant bytes", async (base, exponent, expected, cost) => {
			const hex = (n: bigint) => n.toString(16).padStart(64, "0")
			const to = await deploy(`7f${hex(exponent)}60${base.toString(16).padStart(2, "0")}0a5f5260205ff3`)
			expect(await rpc(url, "eth_call", [{ to }, "latest"])).toBe(`0x${hex(expected)}`)
			const trace = (await rpc(url, "debug_traceCall", [{ to }, "latest", {}])) as {
				structLogs: { op: string; gasCost: string }[]
			}
			expect(trace.structLogs[2]).toMatchObject({ op: "EXP", gasCost: `0x${cost.toString(16)}` })
			const receipt = await transact({ to })
			expect(receipt.status).toBe("0x1")
			expect(BigInt(receipt.gasUsed)).toBe(BigInt(21_019 + cost))
		})
	})

	describe("initial return data", () => {
		it.each([1, 31, 32, 33, 45, 255])("deploys %i bytes using a compact init program", async (length) => {
			// The constructor uses RETURNDATASIZE as zero before any child call.
			const runtime = `00${"ab".repeat(length - 1)}`
			const data = `0x3d60${length.toString(16).padStart(2, "0")}80600a3d3981f3${runtime}`
			const receipt = await transact({ data })
			expect(receipt.status).toBe("0x1")
			expect(await rpc(url, "eth_getCode", [receipt.contractAddress, "latest"])).toBe(`0x${runtime}`)
		})

		it.each([
			["3d", 0],
			["3d3d3d3e59", 0],
			["5f5f5f193e59", 0],
			["60235f525f5f5f3e5f51", 35],
			["36503d", 0],
		] as const)("starts fresh after an unrelated call for %s", async (code, expected) => {
			const to = await deploy(`${code}5f5260205ff3`)
			expect(await rpc(url, "eth_call", [{ to: sizeReader, data: calldata }, "latest"])).toBe(word(3))
			expect(await rpc(url, "eth_call", [{ to, data: calldata }, "latest"])).toBe(word(expected))
		})

		it.each(["5f60015f3e", "60015f5f3e", "60015f195f3e"])("rolls back storage after invalid copy %s", async (code) => {
			const to = await deploy(`60075f55${code}00`)
			const receipt = await transact({ to, gas: "0x186a0" })
			expect(receipt.status).toBe("0x0")
			expect(BigInt(receipt.gasUsed)).toBe(100_000n)
			expect(await slot0(to)).toBe(word(42))
		})
	})

	describe("deployed transient storage", () => {
		it.each([
			["ignores permanent slot zero", "5f5c", 0n, 0n],
			["stores calldata at zero", "5f355f5d5f5c", 99n, 99n],
			["keeps all 256 value bits", "5f355f5d5f5c", (1n << 256n) - 1n, (1n << 256n) - 1n],
			["preserves permanent storage", "5f355f5d5f54", 33n, 42n],
			["reads two keys", "600260015d5f355f5d60015c5f5c01", 17n, 19n],
			["overwrites a previous value", "60035f5d5f355f5d5f5c", 77n, 77n],
			["clears a transient flag", "60015f5d5f5f5d5f5c", 0n, 0n],
			["does not alias high keys", "60015f5d60025f195d5f5c", 0n, 1n],
		] as const)("%s", async (_label, program, input, expected) => {
			const to = await deploy(`${program}5f5260205ff3`)
			const encode = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}`
			const params = { to, data: encode(input) }
			expect(await rpc(url, "eth_call", [params, "latest"])).toBe(encode(expected))
			const trace = (await rpc(url, "debug_traceCall", [params, "latest", {}])) as { structLogs: { op: string }[] }
			expect(trace).toMatchObject({ failed: false, returnValue: encode(expected) })
			expect(trace.structLogs.map((step) => step.op)).toContain(program.includes("5d") ? "TSTORE" : "TLOAD")
			expect(await slot0(to)).toBe(word(42))
		})
		it("only commits explicit permanent writes", async () => {
			// TSTORE(0, 7), SSTORE(1, TLOAD(0))
			const to = await deploy("60075f5d5f5c60015500")
			expect((await transact({ to })).status).toBe("0x1")
			expect(await slot0(to)).toBe(word(42))
			expect(await rpc(url, "eth_getStorageAt", [to, word(1), "latest"])).toBe(word(7))
		})
		it("clears the previous transaction before executing the next one", async () => {
			// Save the initial TLOAD in slot 1, then set a transient flag.
			const to = await deploy("5f5c60015560015f5d00")
			for (let i = 0; i < 2; i++) expect((await transact({ to })).status).toBe("0x1")
			expect(await slot0(to)).toBe(word(42))
			expect(await rpc(url, "eth_getStorageAt", [to, word(1), "latest"])).toBe(word(0))
		})
		it("discards transient and permanent writes on revert", async () => {
			const to = await deploy("60075f5d5f5c5f555f5ffd")
			expect((await transact({ to })).status).toBe("0x0")
			expect(await slot0(to)).toBe(word(42))
		})
	})

	it.each([
		["isolate low byte", "5f3560ff16", 0x1234n, 0x34n],
		["combine flags", "5f35600517", 0x12n, 0x17n],
		["toggle flags", "5f3560ff18", 0x81n, 0x7en],
		["first byte", "5f355f1a", 0xabn << 248n, 0xabn],
		["selector byte", "5f3560031a", 0x12345678n << 224n, 0x78n],
		["move selector", "5f3560e01b", 0x12345678n, 0x12345678n << 224n],
		["signed shift", "5f3560011d", -5n, -3n],
		["wide signed shift", "5f356101001d", -2n, -1n],
		["signed low byte", "5f355f0b", 0x80n, -128n],
		["signed low short", "5f3560010b", 0xffff7fffn, 0x7fffn],
		["replace low byte", "5f3560ff1916604217", 0xabcdefn, 0xabcd42n],
		["multiply the input by seven", "60075f3502", 6n, 42n],
		["divide the input by five", "60055f3504", 24n, 4n],
		["division by zero", "5f5f3504", 7n, 0n],
		["signed division toward zero", "60035f3505", -11n, -3n],
		["unsigned remainder", "60075f3506", 16n, 2n],
		["signed remainder", "60035f3507", -11n, -2n],
		["carry beyond a word", "600360015f3508", -1n, 1n],
		["full precision product", "600360025f3509", 1n << 255n, 1n],
		["compare negative input", "5f5f3513", -1n, 0n],
		["compare positive input", "5f5f3513", 1n, 1n],
	])("deployed arithmetic: %s", async (_label, program, input, expected) => {
		const to = await deploy(`${program}5f5260205ff3`)
		const encode = (value: bigint) => `0x${BigInt.asUintN(256, value).toString(16).padStart(64, "0")}`
		const params = { to, data: encode(input) }
		expect(await rpc(url, "eth_call", [params, "latest"])).toBe(encode(expected))
		const trace = (await rpc(url, "debug_traceCall", [params, "latest", {}])) as {
			failed: boolean
			returnValue: string
		}
		expect(trace.failed).toBe(false)
		expect(trace.returnValue).toBe(encode(expected))
	})

	it.each([
		["empty bytes", "365f5f37365ff3", "", ""],
		["one byte", "365f5f37365ff3", "f1", "f1"],
		["word", "365f5f37365ff3", "fe".repeat(32), "fe".repeat(32)],
		["two words", "365f5f37365ff3", "12".repeat(33), "12".repeat(33)],
		["embedded zeros", "365f5f37365ff3", "00fc0000", "00fc0000"],
		["ABI selector skipped", "600360045f3760035ff3", "deadbeef123456", "123456"],
		["partial input", "60045f5f3760045ff3", "ab01", "ab010000"],
		["unavailable source", "60026101005f3760025ff3", "1133", "0000"],
		["destination gap", "60025f60013760035ff3", "3344", "003344"],
		["complete runtime length", "385f5260205ff300ff", "cafebabe", "09".padStart(64, "0")],
	])("deployed byte copies: %s", async (_label, runtime, input, expected) => {
		const to = await deploy(runtime)
		expect(await rpc(url, "eth_call", [{ to, data: `0x${input}` }, "latest"])).toBe(`0x${expected}`)
	})

	it("eth_estimateGas prices contract calls the same for input, data and both", async () => {
		const legacy = await estimate({ to: sizeReader, data: calldata })
		expect(legacy).toBeGreaterThan(await estimate({ to: sizeReader }))
		expect(await estimate({ to: sizeReader, input: calldata })).toBe(legacy)
		expect(await estimate({ to: sizeReader, ...both })).toBe(legacy)
	})

	it("eth_estimateGas prices input-only deployment as contract creation", async () => {
		// CODECOPY(0, 0x0c, 9) RETURN(0, 9)
		const init = `0x6009600c60003960096000f3${sizeRuntime}`
		const gas = await estimate({ input: init })
		expect(gas).toBe(await estimate({ data: init }))
		// 21,000 base + 32,000 creation, before calldata, execution and code deposit
		expect(gas).toBeGreaterThan(53_000n)
	})

	it.each([
		["input only", { input: calldata }],
		["matching data and input", both],
	])("eth_sendTransaction writes storage and emits one event from %s", async (_name, fields) => {
		const recorder = await deploy(recorderRuntime)
		expect(await transact({ to: recorder, ...fields })).toMatchObject({
			status: "0x1",
			logs: [{ address: recorder, topics: [word(3)], data: "0x" }],
		})
		expect(await slot0(recorder)).toBe(word(3))
	})

	it("eth_sendTransaction takes the revert branch on input and rolls back storage", async () => {
		const guard = await deploy(guardRuntime)
		expect(await transact({ to: guard, input: calldata })).toMatchObject({ status: "0x0", logs: [] })
		expect(await slot0(guard)).toBe(word(42))
	})

	it("eth_sendTransaction charges the same receipt gas for input and data", async () => {
		const empty = await transact({ to: sizeReader })
		const legacy = await transact({ to: sizeReader, data: calldata })
		const alias = await transact({ to: sizeReader, input: calldata })
		expect(BigInt(legacy.gasUsed)).toBeGreaterThan(BigInt(empty.gasUsed))
		expect(alias.gasUsed).toBe(legacy.gasUsed)
	})

	it("treats every spelling of a storage slot quantity as the same slot", async () => {
		const contract = await deploy(sizeRuntime)
		const maxSlot = `0x${"f".repeat(64)}`
		// Write through one spelling, then read through every equivalent spelling.
		const slots = [
			{ write: word(0), reads: ["0x0", "0x00", word(0)], value: word(0xa0) },
			{ write: "0x1", reads: [word(1), "0x01", "0x1"], value: word(0xa1) },
			{ write: "0x000123", reads: ["0x123", "0x0123", word(0x123)], value: word(0xa2) },
			{ write: maxSlot, reads: [maxSlot], value: word(0xa3) },
		]
		// Finish all writes before reading, so distinct slots that collapse into one also fail.
		for (const { write, value } of slots) {
			expect(await rpc(url, "anvil_setStorageAt", [contract, write, value]), `write ${write}`).toBe(true)
		}
		for (const { reads, value } of slots) {
			for (const slot of reads) {
				expect(await rpc(url, "eth_getStorageAt", [contract, slot, "latest"]), `read ${slot}`).toBe(value)
			}
		}
	})

	it("rejects malformed slots as invalid parameters over HTTP", async () => {
		const response = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify([
				{ jsonrpc: "2.0", id: 1, method: "eth_getStorageAt", params: [sizeReader, "0x0g", "latest"] },
				{ jsonrpc: "2.0", id: 2, method: "anvil_setStorageAt", params: [sizeReader, `0x1${"0".repeat(64)}`, word(3)] },
			]),
		})
		expect(response.ok).toBe(true)
		expect(await response.json()).toEqual(
			expect.arrayContaining(
				[1, 2].map((id) => expect.objectContaining({ id, error: expect.objectContaining({ code: -32602 }) })),
			),
		)
		expect(await slot0(sizeReader)).toBe(word(42))
	})
})

it("applies next-block timestamp, base fee and gas limit to auto-mined transactions", { timeout: 20_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		const hex = (n: bigint) => `0x${n.toString(16)}`
		const blockAt = async (number: string) =>
			(await rpc(url, "eth_getBlockByNumber", [number, false])) as { hash: string; timestamp: string }
		const expectAutoMined = async (number: string, fields: Record<string, string>) => {
			const tx = { from, to: `0x${"23".repeat(20)}`, gas: "0x5208" }
			const hash = await rpc(url, "eth_sendTransaction", [tx])
			const block = await blockAt(number)
			expect(block).toMatchObject({ number, transactions: [hash], gasUsed: "0x5208", ...fields })
			expect(await rpc(url, "eth_getTransactionReceipt", [hash])).toMatchObject({
				status: "0x1",
				transactionHash: hash,
				blockNumber: number,
				blockHash: block.hash,
				effectiveGasPrice: "0x12345",
				gasUsed: "0x5208",
			})
		}

		// Derive every expected time from genesis, so the wall clock never affects an assertion.
		const target = BigInt((await blockAt("0x0")).timestamp) + 100_000n
		const gasLimit = "0xa00000"
		await rpc(url, "evm_setNextBlockTimestamp", [hex(target)])
		await rpc(url, "anvil_setNextBlockBaseFeePerGas", ["0x12345"])
		await rpc(url, "anvil_setBlockGasLimit", [gasLimit])
		await expectAutoMined("0x1", { timestamp: hex(target), baseFeePerGas: "0x12345", gasLimit })

		// The one-shot timestamp is spent, so the interval sets the next time. The gas limit persists.
		await rpc(url, "anvil_setBlockTimestampInterval", ["0xc"])
		await expectAutoMined("0x2", { timestamp: hex(target + 12n), gasLimit })
	} finally {
		await node.stop()
	}
})

describe("packaged abi-encode arrays", () => {
	const encode = (signature: string, value: string) =>
		execFileSync(process.execPath, [cli, "abi-encode", signature, value], {
			encoding: "utf8",
			timeout: 15_000,
		}).trim()

	// Each argument is one 32-byte ABI word, written as unpadded hex.
	const abi = (...words: readonly string[]) => `0x${words.map((word) => word.padStart(64, "0")).join("")}`

	// Array offset, length 1, then 10^18 + 1, which a JavaScript number cannot represent.
	const largeValue = abi("20", "1", "de0b6b3a7640001")

	it("encodes a bare integer above Number.MAX_SAFE_INTEGER exactly", () => {
		expect(encode("f(uint256[])", "[1000000000000000001]")).toBe(largeValue)
	}, 20_000)

	it("encodes the equivalent quoted integer exactly", () => {
		expect(encode("f(uint256[])", '["1000000000000000001"]')).toBe(largeValue)
	}, 20_000)

	it("encodes nested arrays with correct offsets and lengths", () => {
		const expected = abi(
			"20", // offset of the outer array
			"2", // outer length
			"40", // offset of [1,2], measured from the word after the outer length
			"a0", // offset of [3]: 0x40 + three words for [1,2]
			"2", // length of [1,2]
			"1",
			"2",
			"1", // length of [3]
			"3",
		)

		expect(encode("f(uint256[][])", "[[1,2],[3]]")).toBe(expected)
	}, 20_000)

	it.each([
		[
			"exact scientific notation",
			"int256[]",
			"[9.007199254740993e15,1e18]",
			abi("20", "2", "20000000000001", "de0b6b3a7640000"),
		],
		[
			"negative integer",
			"int256[]",
			"[-1000000000000000001]",
			abi("20", "1", ((1n << 256n) - 1000000000000000001n).toString(16)),
		],
		["full unsigned word", "uint256[]", `[${(1n << 256n) - 1n}]`, abi("20", "1", "f".repeat(64))],
		["fixed array", "uint256[2]", "[9007199254740993,0]", abi("20000000000001", "0")],
		["fixed rows", "uint256[2][]", "[[1,2],[3,4]]", abi("20", "2", "1", "2", "3", "4")],
		["empty row", "uint256[][]", "[[],[1]]", abi("20", "2", "40", "60", "0", "1", "1")],
		["boolean rows", "bool[][]", "[[true,false]]", abi("20", "1", "20", "2", "1", "0")],
		["legacy quoted rows", "uint256[][]", '["[1,2]","[3]"]', abi("20", "2", "40", "a0", "2", "1", "2", "1", "3")],
	])(
		"encodes %s",
		(_label, type, value, expected) => {
			expect(encode(`f(${type})`, value)).toBe(expected)
		},
		20_000,
	)
})

it("evm_revert restores head, blocks, transactions and the pending pool", { timeout: 30_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		const [from] = (await rpc(url, "eth_accounts")) as string[]

		const address = (byte: string) => `0x${byte.repeat(20)}`
		// Separate recipients make the effects of nonce reuse visible in the final balances.
		const send = (byte: string, value: string) =>
			rpc(url, "eth_sendTransaction", [{ from, to: address(byte), value }]) as Promise<string>
		const balance = (byte: string) => rpc(url, "eth_getBalance", [address(byte), "latest"])
		const block = (tag: string) => rpc(url, "eth_getBlockByNumber", [tag, false]) as Promise<{ hash: string }>
		const head = () => Promise.all([rpc(url, "eth_blockNumber"), block("latest")] as const)
		const lookup = (hash: string) =>
			Promise.all([rpc(url, "eth_getTransactionByHash", [hash]), rpc(url, "eth_getTransactionReceipt", [hash])])

		// Automining: block 1 predates the snapshot, and the revert discards block 2.
		const kept = await send("a1", "0x1")
		const autoHead = await head()
		const autoSnapshot = await rpc(url, "evm_snapshot")
		const discarded = await send("b2", "0x2")

		expect(await rpc(url, "evm_revert", [autoSnapshot])).toBe(true)
		expect(await head()).toEqual(autoHead)
		expect(await lookup(discarded)).toEqual([null, null])
		expect(await lookup(kept)).toMatchObject([{ hash: kept }, { status: "0x1", blockNumber: "0x1" }])

		// The replacement reuses the discarded nonce and block number on top of the restored head.
		const replacement = await send("c3", "0x3")
		expect((await lookup(replacement))[0]).toMatchObject({ to: address("c3") })
		expect(await block("0x2")).toMatchObject({ parentHash: autoHead[1].hash, transactions: [replacement] })

		// Manual mining: one transfer is pending at the snapshot. Afterwards it is mined with a second
		// transfer, and a third stays in the pool, so the revert must undo both a block and a pool entry.
		await rpc(url, "evm_setAutomine", [false])
		const pending = await send("d4", "0x4")
		const [pendingTransaction] = await lookup(pending)
		const manualHead = await head()
		const manualSnapshot = await rpc(url, "evm_snapshot")
		const discardedMined = await send("e5", "0x5")
		await rpc(url, "evm_mine")
		const discardedPending = await send("f6", "0x6")

		expect([await rpc(url, "evm_revert", [manualSnapshot]), await head()]).toEqual([true, manualHead])
		expect(await lookup(pending)).toEqual([pendingTransaction, null])
		expect([await lookup(discardedMined), await lookup(discardedPending)]).toEqual([
			[null, null],
			[null, null],
		])

		// Mining after the restore includes only the transfer that was pending at the snapshot.
		await rpc(url, "evm_mine")
		expect([await block("latest"), ...(await lookup(pending))]).toMatchObject([
			{ number: "0x3", parentHash: manualHead[1].hash, transactions: [pending] },
			{ hash: pending },
			{ status: "0x1", blockNumber: "0x3" },
		])
		expect([
			await rpc(url, "eth_getTransactionCount", [from, "latest"]),
			...(await Promise.all(["a1", "b2", "c3", "d4", "e5", "f6"].map(balance))),
		]).toEqual(["0x3", "0x1", "0x0", "0x3", "0x4", "0x0", "0x0"])
	} finally {
		await node.stop()
	}
})

it("keeps genesis distinct from mined blocks by number and hash", { timeout: 20_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		const byNumber = async (number: string) =>
			(await rpc(url, "eth_getBlockByNumber", [number, false])) as { hash: string }
		const byHash = (hash: string) => rpc(url, "eth_getBlockByHash", [hash, false])

		const genesis = await byNumber("0x0")
		expect(genesis).toMatchObject({ number: "0x0", hash: expect.any(String), transactions: [] })

		// The transfer automines block 1, then evm_mine adds an empty block 2.
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		const to = `0x${"11".repeat(20)}`
		const txHash = await rpc(url, "eth_sendTransaction", [{ from, to, value: "0x1" }])
		await rpc(url, "evm_mine")

		const [first, second] = await Promise.all([byNumber("0x1"), byNumber("0x2")])
		expect(first).toMatchObject({
			number: "0x1",
			hash: expect.any(String),
			parentHash: genesis.hash,
			transactions: [txHash],
		})
		expect(second).toMatchObject({
			number: "0x2",
			hash: expect.any(String),
			parentHash: first.hash,
			transactions: [],
		})
		expect(new Set([genesis.hash, first.hash, second.hash]).size).toBe(3)

		// Mining must not change genesis, and each hash must resolve to its own block.
		expect(await byNumber("0x0")).toEqual(genesis)
		expect(await Promise.all([genesis, first, second].map(({ hash }) => byHash(hash)))).toEqual([
			genesis,
			first,
			second,
		])

		const [transaction, receipt, balance] = await Promise.all([
			rpc(url, "eth_getTransactionByHash", [txHash]),
			rpc(url, "eth_getTransactionReceipt", [txHash]),
			rpc(url, "eth_getBalance", [to, "latest"]),
		])
		const inclusion = { blockHash: first.hash, blockNumber: "0x1" }
		expect(transaction).toMatchObject({ hash: txHash, ...inclusion })
		expect(receipt).toMatchObject({ transactionHash: txHash, status: "0x1", ...inclusion })
		expect(balance).toBe("0x1")
	} finally {
		await node.stop()
	}
})

it("mines transactions and empty blocks on an interval until stopped", { timeout: 20_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		expect(from).toMatch(/^0x[0-9a-fA-F]{40}$/)

		await rpc(url, "evm_setIntervalMining", [100])
		const hash = await rpc(url, "eth_sendTransaction", [{ from, to: from, value: "0x1" }])

		// A later empty block proves the timer mines without a transaction to trigger it.
		await vi.waitFor(
			async () => {
				const receipt = (await rpc(url, "eth_getTransactionReceipt", [hash])) as {
					status: string
					blockNumber: string
				} | null
				if (!receipt) throw new Error(`Transaction ${hash} was not mined`)
				expect(receipt.status).toBe("0x1")
				const latest = (await rpc(url, "eth_getBlockByNumber", ["latest", false])) as {
					number: string
					transactions: unknown[]
				}
				expect(BigInt(latest.number)).toBeGreaterThan(BigInt(receipt.blockNumber))
				expect(latest.transactions).toHaveLength(0)
			},
			{ timeout: 4_000, interval: 50 },
		)

		await rpc(url, "evm_setIntervalMining", [0])
		const stoppedAt = await rpc(url, "eth_blockNumber")
		// Wait several former intervals so a leaked timer would advance the height.
		await new Promise<void>((done) => setTimeout(done, 500))
		expect(await rpc(url, "eth_blockNumber")).toBe(stoppedAt)
	} finally {
		await node.stop()
	}
})

it("anvil_reset restores the funded devnet and discards prior chain state", { timeout: 30_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		const to = `0x${"a1".repeat(20)}`

		const state = () =>
			Promise.all([
				rpc(url, "eth_accounts"),
				rpc(url, "eth_blockNumber"),
				rpc(url, "eth_getBalance", [from, "latest"]),
				rpc(url, "eth_getTransactionCount", [from, "latest"]),
				rpc(url, "eth_getBalance", [to, "latest"]),
			])
		const initial = [[from], "0x0", "0x21e19e0c9bab2400000", "0x0", "0x0"]
		expect(await state()).toEqual(initial)

		// The second pass proves that the reset account can send again and that reset is repeatable.
		for (const value of ["0x1", "0x2"]) {
			const hash = (await rpc(url, "eth_sendTransaction", [{ from, to, value }])) as string
			const mined = (await rpc(url, "eth_getBlockByNumber", ["0x1", false])) as { hash: string }
			const lookup = () =>
				Promise.all([
					rpc(url, "eth_getTransactionByHash", [hash]),
					rpc(url, "eth_getTransactionReceipt", [hash]),
					rpc(url, "eth_getBlockByNumber", ["0x1", false]),
					rpc(url, "eth_getBlockByHash", [mined.hash, false]),
				])
			expect(await lookup()).toMatchObject([
				{ hash },
				{ transactionHash: hash, status: "0x1", blockNumber: "0x1", blockHash: mined.hash },
				{ number: "0x1", transactions: [hash] },
				{ number: "0x1", transactions: [hash] },
			])
			expect(await rpc(url, "eth_getBalance", [to, "latest"])).toBe(value)

			// Taken after mining, so a snapshot that survived the reset would bring block 1 back.
			const snapshot = await rpc(url, "evm_snapshot")
			await rpc(url, "anvil_reset")

			expect(await state()).toEqual(initial)
			expect(await lookup()).toEqual([null, null, null, null])

			const response = await fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "evm_revert", params: [snapshot] }),
			})
			expect(response.ok).toBe(true)
			expect(await response.json()).toMatchObject({ id: 2, error: { code: -32603 } })
			expect(await state()).toEqual(initial)
			expect(await lookup()).toEqual([null, null, null, null])
		}
	} finally {
		await node.stop()
	}
})

it("inherits the upstream chain ID and height unless --chain-id overrides the ID", { timeout: 45_000 }, async () => {
	const children: ReturnType<typeof start>[] = []
	const launch = async (...args: string[]) => {
		const child = start(process.execPath, [cli, "node", "--port", "0", ...args])
		children.push(child)
		const listening = await child.waitFor(/Listening on (http:\/\/127\.0\.0\.1:\d+)/)
		return String(listening[1])
	}
	const hex = (n: number) => `0x${n.toString(16)}`
	const to = `0x${"42".repeat(20)}`

	const mine = async (url: string) => {
		const [from] = (await rpc(url, "eth_accounts")) as [string]
		const hash = await rpc(url, "eth_sendTransaction", [{ from, to, value: "0x1" }])
		return rpc(url, "eth_getTransactionReceipt", [hash])
	}
	const expectHead = async (url: string, height: number) => {
		expect(await rpc(url, "eth_blockNumber")).toBe(hex(height))
	}
	const block = async (url: string, height: number) =>
		(await rpc(url, "eth_getBlockByNumber", [hex(height), false])) as { hash: string }
	try {
		const upstream = await launch("--chain-id", "8453")
		expect(await rpc(upstream, "eth_chainId")).toBe("0x2105")
		await rpc(upstream, "anvil_mine", ["0x4"])
		await expectHead(upstream, 4)

		const forks = [
			{ args: ["--fork-block-number", "3"], height: 3, chainId: 8453 },
			{ args: ["--chain-id", "777"], height: 4, chainId: 777 },
		]
		for (const { args, height, chainId } of forks) {
			const fork = await launch("--fork-url", upstream, ...args)
			expect(await rpc(fork, "eth_chainId")).toBe(hex(chainId))
			expect(await rpc(fork, "net_version")).toBe(String(chainId))
			await expectHead(fork, height)

			// The first local block links to the local fork header, and the second links to the first.
			const snapshot = await rpc(fork, "evm_snapshot")
			const receipt = await mine(fork)
			await rpc(fork, "evm_mine")
			await expectHead(fork, height + 2)
			const parent = await block(fork, height)
			expect(await rpc(fork, "eth_getBlockByNumber", ["earliest", false])).toEqual(parent)
			expect(await rpc(fork, "eth_getBlockByNumber", [hex(height - 1), false])).toBeNull()
			const first = await block(fork, height + 1)
			const second = await block(fork, height + 2)
			expect(receipt).toMatchObject({ blockNumber: hex(height + 1), blockHash: first.hash, status: "0x1" })
			expect(first).toMatchObject({ number: hex(height + 1), parentHash: parent.hash })
			expect(second).toMatchObject({ number: hex(height + 2), parentHash: first.hash })

			// Revert and reset both return to the fork height.
			expect(await rpc(fork, "evm_revert", [snapshot])).toBe(true)
			await expectHead(fork, height)
			await mine(fork)
			await expectHead(fork, height + 1)
			expect(await rpc(fork, "anvil_reset")).toBeNull()
			await expectHead(fork, height)
		}
		await expectHead(upstream, 4)
	} finally {
		for (const child of children.reverse()) await child.stop()
	}
})

it("mines by gas price across senders while keeping each sender's nonce order", { timeout: 20_000 }, async () => {
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "2"])
	try {
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		const url = `http://127.0.0.1:${port}`
		const [a, b] = (await rpc(url, "eth_accounts")) as [string, string]
		expect(a).toMatch(/^0x[0-9a-fA-F]{40}$/)
		expect(b).toMatch(/^0x[0-9a-fA-F]{40}$/)
		expect(a).not.toBe(b)

		const send = (from: string, to: string, nonce: string, gwei: number) =>
			rpc(url, "eth_sendTransaction", [
				{ from, to, nonce, value: "0x1", gasPrice: `0x${(gwei * 1_000_000_000).toString(16)}` },
			])

		await rpc(url, "evm_setAutomine", [false])
		const a0 = await send(a, b, "0x0", 2)
		const a1 = await send(a, b, "0x1", 7)
		const b0 = await send(b, a, "0x0", 4)
		await rpc(url, "evm_mine")

		// A1 pays the most but cannot run before A0, so B0 outbids the only executable transaction from A.
		const mined = [b0, a0, a1]
		const block = (await rpc(url, "eth_getBlockByNumber", ["latest", false])) as {
			number: string
			hash: string
			transactions: unknown[]
		}
		expect(block.number).toBe("0x1")
		expect(block.transactions).toEqual(mined)

		// Each transfer uses 21,000 gas, so cumulative gas must grow in block order.
		const receipts = await Promise.all(mined.map((hash) => rpc(url, "eth_getTransactionReceipt", [hash])))
		const included = { status: "0x1", blockNumber: block.number, blockHash: block.hash, gasUsed: "0x5208" }
		expect(receipts).toMatchObject([
			{ ...included, transactionHash: b0, transactionIndex: "0x0", cumulativeGasUsed: "0x5208" },
			{ ...included, transactionHash: a0, transactionIndex: "0x1", cumulativeGasUsed: "0xa410" },
			{ ...included, transactionHash: a1, transactionIndex: "0x2", cumulativeGasUsed: "0xf618" },
		])
	} finally {
		await node.stop()
	}
})

it.each([false, true])(
	"runs an optimized solc 0.8.39 contract through packaged chop node (viaIR: %s)",
	{ timeout: 60_000 },
	async (viaIR) => {
		const solc = (await import("solc")).default
		const input = {
			language: "Solidity",
			sources: {
				"Counter.sol": {
					content: `${preamble} contract Counter { uint public number; event Set(uint value); function set(uint value) external { require(value < 100); number = value; emit Set(value); } }`,
				},
			},
			settings: {
				optimizer: { enabled: true, runs: 200 },
				viaIR,
				evmVersion: "shanghai",
				metadata: { appendCBOR: false },
				outputSelection: { "*": { "": ["ast"], "*": ["evm.bytecode.object", "evm.deployedBytecode.object"] } },
			},
		}
		const output = JSON.parse(solc.compile(JSON.stringify(input)))
		expect((output.errors ?? []).filter((e: { severity: string }) => e.severity === "error")).toEqual([])
		const { bytecode, deployedBytecode } = output.contracts["Counter.sol"].Counter.evm
		const runtime = `0x${deployedBytecode.object}`
		expect(runtime).toMatch(/^0x(?:[0-9a-f]{2})+$/)

		const topic = `0x${
			output.sources["Counter.sol"].ast.nodes
				.find((n: { nodeType: string }) => n.nodeType === "ContractDefinition")
				.nodes.find((n: { nodeType: string }) => n.nodeType === "EventDefinition").eventSelector
		}`

		const word = (value: number) => value.toString(16).padStart(64, "0")
		const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
		try {
			const url = `http://${(await node.waitFor(/(127\.0\.0\.1:\d+)/))?.[1]}`
			const [from] = (await rpc(url, "eth_accounts")) as string[]
			const deployHash = await rpc(url, "eth_sendTransaction", [{ from, data: `0x${bytecode.object}` }])
			const receipt = (await rpc(url, "eth_getTransactionReceipt", [deployHash])) as {
				status: string
				contractAddress: string
			}
			expect(receipt.status).toBe("0x1")
			const address = receipt.contractAddress
			expect(address).toMatch(/^0x[0-9a-f]{40}$/)
			expect(await rpc(url, "eth_getCode", [address, "latest"])).toBe(runtime)

			const expectNumber = async (value: number) => {
				expect(await rpc(url, "eth_call", [{ to: address, data: "0x8381f58a" }, "latest"])).toBe(`0x${word(value)}`)
				expect(await rpc(url, "eth_getStorageAt", [address, `0x${word(0)}`, "latest"])).toBe(`0x${word(value)}`)
			}
			const set = async (value: number) => {
				const hash = await rpc(url, "eth_sendTransaction", [{ from, to: address, data: `0x60fe47b1${word(value)}` }])
				return { hash, receipt: await rpc(url, "eth_getTransactionReceipt", [hash]) }
			}
			await expectNumber(0)

			// 99 is the largest accepted value.
			const ok = await set(99)
			const event = { address, transactionHash: ok.hash, topics: [topic], data: `0x${word(99)}`, logIndex: "0x0" }
			expect(ok.receipt).toMatchObject({ status: "0x1", logs: [event] })
			await expectNumber(99)

			// 100 reverts, leaving storage and logs unchanged.
			expect((await set(100)).receipt).toMatchObject({ status: "0x0", logs: [] })
			await expectNumber(99)
			expect(await rpc(url, "eth_getLogs", [{ fromBlock: "earliest", address }])).toMatchObject([event])
		} finally {
			await node.stop()
		}
	},
)

describe("packaged top-level address context", () => {
	let node: ReturnType<typeof start>
	let url: string
	let senders: [string, string]
	let target: string
	let other: string
	const zero = `0x${"00".repeat(20)}`
	// Every frame here is top level, so CALLER and ORIGIN must both equal the sender.
	const runtime = [
		"30600055", // ADDRESS PUSH1 0 SSTORE: slot 0 = ADDRESS
		"33600155", // CALLER PUSH1 1 SSTORE: slot 1 = CALLER
		"32600255", // ORIGIN PUSH1 2 SSTORE: slot 2 = ORIGIN
		"30600052", // ADDRESS PUSH1 0x00 MSTORE
		"33602052", // CALLER PUSH1 0x20 MSTORE
		"32604052", // ORIGIN PUSH1 0x40 MSTORE
		"60606000f3", // PUSH1 0x60 PUSH1 0 RETURN: return the three words
	].join("")
	const init = [
		"0x",
		"30600355", // ADDRESS PUSH1 3 SSTORE: slot 3 = constructor ADDRESS
		"33600455", // CALLER PUSH1 4 SSTORE: slot 4 = constructor CALLER
		"32600555", // ORIGIN PUSH1 5 SSTORE: slot 5 = constructor ORIGIN
		"601d6018600039", // CODECOPY(dest = 0, offset = 0x18, size = 0x1d): copy the runtime
		"601d6000f3", // RETURN(0, 0x1d): deploy the runtime
		runtime,
	].join("")

	const word = (hex: string) => hex.slice(2).toLowerCase().padStart(64, "0")
	const words = (contract: string, sender: string) => [contract, sender, sender].map((value) => `0x${word(value)}`)
	const packed = (contract: string, sender: string) => `0x${[contract, sender, sender].map(word).join("")}`
	const slots = (contract: string, first: number) =>
		Promise.all(
			[0, 1, 2].map((i) =>
				rpc(url, "eth_getStorageAt", [contract, `0x${(first + i).toString(16).padStart(64, "0")}`, "latest"]),
			),
		)
	const transact = async (tx: Record<string, unknown>) => {
		const hash = await rpc(url, "eth_sendTransaction", [tx])
		return (await rpc(url, "eth_getTransactionReceipt", [hash])) as { status: string; contractAddress: string }
	}
	const empty = Array(3).fill(`0x${"0".repeat(64)}`)

	const deploy = async (from: string) => {
		const { status, contractAddress } = await transact({ from, data: init })
		expect(status).toBe("0x1")
		return contractAddress
	}
	beforeAll(async () => {
		node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "2"])
		const port = (await node.waitFor(/Listening on http:\/\/127\.0\.0\.1:(\d+)/))?.[1]
		url = `http://127.0.0.1:${port}`
		senders = (await rpc(url, "eth_accounts")) as [string, string]
		expect(senders[0]).not.toBe(senders[1])
		target = await deploy(senders[0])
		other = await deploy(senders[1])
	}, 30_000)
	afterAll(async () => {
		await node?.stop()
	})

	it("installs code with each constructor's own address and deployer", async () => {
		expect(target).not.toBe(other)
		for (const [address, from] of [
			[target, senders[0]],
			[other, senders[1]],
		] as const) {
			expect(await rpc(url, "eth_getCode", [address, "latest"])).toBe(`0x${runtime}`)
			expect(await slots(address, 3)).toEqual(words(address, from))
		}
	})

	for (const index of [0, 1] as const) {
		it(`reads the deployed address and account ${index} through eth_call without persisting writes`, async () => {
			const from = senders[index]
			expect(await rpc(url, "eth_call", [{ from, to: target }, "latest"])).toBe(packed(target, from))
			expect(await slots(target, 0)).toEqual(empty)
		})
		it(`traces contract and sender reads for account ${index} without persisting writes`, async () => {
			const from = senders[index]
			const trace = (await rpc(url, "debug_traceCall", [{ from, to: target }, "latest"])) as {
				failed: boolean
				returnValue: string
				structLogs: { op: string }[]
			}
			expect(trace).toMatchObject({ failed: false, returnValue: packed(target, from) })
			const reads = trace.structLogs.map(({ op }) => op).filter((op) => /^(ADDRESS|CALLER|ORIGIN)$/.test(op))
			expect(reads).toEqual(["ADDRESS", "CALLER", "ORIGIN", "ADDRESS", "CALLER", "ORIGIN"])
			expect(await slots(target, 0)).toEqual(empty)
		})
	}

	it("defaults both sender opcodes to zero when eth_call omits from", async () => {
		expect(await rpc(url, "eth_call", [{ to: target }, "latest"])).toBe(packed(target, zero))
	})
	it("keeps the deployed address when debug_traceCall omits from", async () => {
		expect(await rpc(url, "debug_traceCall", [{ to: target }, "latest"])).toMatchObject({
			failed: false,
			returnValue: packed(target, zero),
		})
	})
	it("keeps the sender when raw code has no target", async () => {
		const from = senders[1]
		expect(await rpc(url, "eth_call", [{ from, data: `0x${runtime}` }, "latest"])).toBe(packed(zero, from))
	})
	it("returns all zero words for a raw trace with no addresses", async () => {
		expect(await rpc(url, "debug_traceCall", [{ data: `0x${runtime}` }, "latest"])).toMatchObject({
			failed: false,
			returnValue: packed(zero, zero),
		})
	})

	it("commits each transaction's sender to the right contract without overwriting constructor storage", async () => {
		for (const from of senders) {
			expect((await transact({ from, to: other, data: "0x" })).status).toBe("0x1")
			expect(await slots(other, 0)).toEqual(words(other, from))
		}
		expect(await slots(other, 3)).toEqual(words(other, senders[1]))
		expect(await slots(target, 0)).toEqual(empty)
	})
})

describe("packaged MCP storage keys", () => {
	const client = new Client({ name: "chop-storage", version: "1.0.0" })
	const word = (n: number) => `0x${n.toString(16).padStart(64, "0")}`
	const address = `0x${"42".repeat(20)}`
	const write = (slot: string) =>
		client.callTool({ name: "anvil_setStorageAt", arguments: { address, slot, value: word(42) } })
	const read = (slot: string) => client.callTool({ name: "eth_getStorageAt", arguments: { address, slot } })
	beforeAll(async () => {
		await client.connect(
			new StdioClientTransport({ command: process.execPath, args: [resolve("dist/bin/chop-mcp.js")] }),
		)
	}, 30_000)
	afterAll(async () => {
		await client.close()
	})
	it.each([
		["0x0", word(0)],
		["0x01", word(1)],
		[word(2), "0x2"],
		[word(3), "0x03"],
		["0xFf", "0xff"],
		["0x100", "0x0100"],
	])("writes %s and reads %s", async (key, alias) => {
		expect((await write(key)).isError).not.toBe(true)
		expect((await read(alias)).content).toEqual([{ type: "text", text: "0x2a" }])
	})
	it.each(["0x4", "0x05"])("reads %s through the storage resource", async (slot) => {
		expect((await write(word(Number(slot)))).isError).not.toBe(true)
		const uri = `chop://account/${address}/storage/${slot}`
		expect((await client.readResource({ uri })).contents).toEqual([{ uri, text: word(42), mimeType: "text/plain" }])
	})
	it.each(["0xgg", `0x1${"0".repeat(64)}`])("rejects %s at every storage boundary", async (slot) => {
		expect((await write(slot)).isError).toBe(true)
		expect((await read(slot)).isError).toBe(true)
		await expect(client.readResource({ uri: `chop://account/${address}/storage/${slot}` })).rejects.toThrow()
	})
})

it("runs a contract that calls another contract and a precompile through the packaged MCP server", async () => {
	const client = new Client({ name: "chop-contracts", version: "1.0.0" })
	const inner = `0x${"b2".repeat(20)}`
	const outer = `0x${"b1".repeat(20)}`
	await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/bin/chop-mcp.js")] }))
	try {
		for (const [address, code] of [
			// Return 42.
			[inner, "0x602a5f5260205ff3"],
			// Store what the inner contract returns in memory, then return its SHA-256 hash from precompile 0x02.
			[outer, `0x60205f5f5f73${inner.slice(2)}5afa5060205f60205f60025afa5060205ff3`],
		]) {
			const set = await client.callTool({ name: "anvil_setCode", arguments: { address, code } })
			expect(set.isError).not.toBe(true)
		}
		const { content } = await client.callTool({ name: "eth_call", arguments: { to: outer } })
		const hash = createHash("sha256")
			.update(Buffer.from("2a".padStart(64, "0"), "hex"))
			.digest("hex")
		expect(JSON.stringify(content)).toContain(hash)
	} finally {
		await client.close()
	}
})

it("releases a Solidity timelock after the chain clock passes and binds a digest to the chain", {
	timeout: 60_000,
}, async () => {
	const solc = (await import("solc")).default
	const input = {
		language: "Solidity",
		sources: {
			"Timelock.sol": {
				content: `${preamble} contract Timelock {
					uint public immutable unlockTime = block.timestamp + 1 days;
					uint public releasedAt;
					function release() external { require(block.timestamp >= unlockTime, "locked"); releasedAt = block.number; }
					function domain() external view returns (bytes32) { return keccak256(abi.encode(block.chainid, address(this))); }
				}`,
			},
		},
		settings: {
			optimizer: { enabled: true, runs: 200 },
			evmVersion: "shanghai",
			metadata: { appendCBOR: false },
			outputSelection: { "*": { "*": ["evm.bytecode.object", "evm.methodIdentifiers"] } },
		},
	}
	const output = JSON.parse(solc.compile(JSON.stringify(input)))
	expect((output.errors ?? []).filter((e: { severity: string }) => e.severity === "error")).toEqual([])
	const { bytecode, methodIdentifiers } = output.contracts["Timelock.sol"].Timelock.evm

	type Fields = Record<string, string>
	const word = (value: bigint) => value.toString(16).padStart(64, "0")
	const node = start(process.execPath, [cli, "node", "--port", "0", "--accounts", "1", "--chain-id", "4242"])
	try {
		const url = `http://${(await node.waitFor(/(127\.0\.0\.1:\d+)/))?.[1]}`
		const [from] = (await rpc(url, "eth_accounts")) as string[]
		const send = async (tx: Fields) => {
			const hash = await rpc(url, "eth_sendTransaction", [{ from, ...tx }])
			const receipt = (await rpc(url, "eth_getTransactionReceipt", [hash])) as Fields
			const block = (await rpc(url, "eth_getBlockByNumber", [receipt.blockNumber, false])) as Fields
			return { receipt, block }
		}
		const deployed = await send({ data: `0x${bytecode.object}` })
		expect(deployed.receipt.status).toBe("0x1")
		const to = String(deployed.receipt.contractAddress)
		const read = async (name: string) =>
			rpc(url, "eth_call", [{ to, data: `0x${methodIdentifiers[`${name}()`]}` }, "latest"])
		const release = { to, data: `0x${methodIdentifiers["release()"]}` }

		const unlockTime = BigInt(String(deployed.block.timestamp)) + 86_400n
		expect(await read("unlockTime")).toBe(`0x${word(unlockTime)}`)
		expect((await send(release)).receipt.status).toBe("0x0")
		expect(await read("releasedAt")).toBe(`0x${word(0n)}`)

		// Blocks mined within one second run slightly ahead of the wall clock, so leave a minute of margin.
		await rpc(url, "evm_increaseTime", ["0x151bc"])
		const released = await send(release)
		expect(released.receipt.status).toBe("0x1")
		expect(BigInt(String(released.block.timestamp))).toBeGreaterThanOrEqual(unlockTime)
		expect(await read("releasedAt")).toBe(`0x${word(BigInt(String(released.block.number)))}`)

		const preimage = `0x${word(4242n)}${to.slice(2).padStart(64, "0")}`
		const digest = spawnSync(process.execPath, [cli, "keccak", preimage], { encoding: "utf8" })
		expect(await read("domain")).toBe(digest.stdout.trim())
	} finally {
		await node.stop()
	}
})
