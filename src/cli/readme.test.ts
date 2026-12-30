/**
 * Runs the README's own commands, so a changed command, flag, default or printed result fails here.
 */
import { type ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { runCli } from "./test-helpers.js"

const readme = readFileSync("README.md", "utf8")
/** The same text with code blanked, so a shell comment is not taken for a heading. */
const prose = readme.replace(/^```[\s\S]*?^```/gm, (code) => " ".repeat(code.length))

/** The text between a heading and the next heading of the same level or above. */
const section = (heading: string): string => {
	const start = prose.indexOf(`\n${heading}\n`)
	if (start < 0) throw new Error(`README.md has no section ${heading}`)
	const from = start + heading.length + 2
	const body = readme.slice(from)
	const end = prose.slice(from).search(new RegExp(`^#{1,${heading.indexOf(" ")}} `, "m"))
	return end < 0 ? body : body.slice(0, end)
}
const firstBlock = (heading: string): string => {
	const block = /```bash\n([\s\S]*?)```/.exec(section(heading))
	if (!block?.[1]) throw new Error(`${heading} has no bash block`)
	return block[1]
}

/** Each quick start command with the `# ` lines printed under it. */
const quickStart = (() => {
	const steps: Array<{ args: string; printed: string[] }> = []
	for (const paragraph of firstBlock("## Quick Start").split("\n\n")) {
		// A comment above the first command is a title, not output.
		let current: (typeof steps)[number] | undefined
		for (const line of paragraph.split("\n")) {
			if (line.startsWith("chop ")) {
				current = { args: line.slice(5), printed: [] }
				steps.push(current)
			} else if (line.startsWith("# ")) current?.printed.push(line.slice(2))
		}
	}
	return steps
})()
const step = (prefix: string) => {
	const found = quickStart.find(({ args }) => args.startsWith(prefix))
	if (!found) throw new Error(`The quick start has no chop ${prefix}`)
	return found
}

/** The command names in every reference table, with the flags each row shows. */
const reference = [...readme.matchAll(/^\| `chop ([a-z0-9-]+)([^`]*)`/gm)].map((row) => ({
	name: row[1] as string,
	flags: [...(row[2] as string).matchAll(/--[a-z-]+/g)].map((flag) => flag[0]),
}))

const ok = async (args: string): Promise<string> => {
	const { exitCode, stderr, stdout } = await runCli(args)
	expect(exitCode, `chop ${args}\n${stderr}`).toBe(0)
	return stdout.trim()
}

const transfer = '"transfer(address,uint256)"'
const vitalik = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
const calldata =
	"0xa9059cbb000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa9604500000000000000000000000000000000000000000000000000000000000003e8"

/** One known answer for each offline command in the reference tables. */
const answers: Record<string, ReadonlyArray<readonly [args: string, output: string | RegExp]>> = {
	"abi-encode": [
		[`${transfer} ${vitalik} 1000`, `0x${calldata.slice(10)}`],
		['--packed "f(uint8,uint16)" 1 2', "0x010002"],
	],
	calldata: [[`${transfer} ${vitalik} 1000`, calldata]],
	"abi-decode": [[`${transfer} 0x${calldata.slice(10)}`, /0xd8da6bf26964af9d7eed9e03e53415d37aa96045\s+1000/i]],
	"calldata-decode": [[`${transfer} ${calldata}`, /0xd8da6bf26964af9d7eed9e03e53415d37aa96045\s+1000/i]],
	keccak: [[transfer, "0xa9059cbb2ab09eb219583f4a59a5d0623ade346d962bcd4e46b11da047c9049b"]],
	sig: [[transfer, "0xa9059cbb"]],
	"sig-event": [
		['"Transfer(address,address,uint256)"', "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"],
	],
	"hash-message": [['"hello world"', "0xd9eba16ed0ecae432b71fe008c98cc872bb4cc214d3220a36f365326cf807d68"]],
	"from-wei": [
		["1000000000000000000", "1.000000000000000000"],
		["1000000000 gwei", /^1(\.0+)?$/],
	],
	"to-wei": [["1", "1000000000000000000"]],
	"to-hex": [["255", "0xff"]],
	"to-dec": [["0xff", "255"]],
	"to-base": [["255 --base-out 2", /11111111$/]],
	"from-utf8": [["hello", "0x68656c6c6f"]],
	"to-utf8": [["0x68656c6c6f", "hello"]],
	"to-bytes32": [["0x01", `0x${"1".padStart(64, "0")}`]],
	"from-rlp": [["0x83646f67", /0x646f67/]],
	"to-rlp": [["0x646f67", "0x83646f67"]],
	shl: [["1 8", "0x100"]],
	shr: [["256 8", "0x1"]],
	"to-check-sum-address": [[vitalik.toLowerCase(), vitalik]],
	"compute-address": [
		["--deployer 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 --nonce 0", "0x5FbDB2315678afecb367f032d93F642f64180aa3"],
	],
	// The first example in EIP-1014.
	create2: [
		[
			`--deployer 0x0000000000000000000000000000000000000000 --salt 0x${"0".repeat(64)} --init-code 0x00`,
			"0x4D1A2e2bB4F88F0250f26Ffff098B0b30B26BF38",
		],
	],
	disassemble: [["0x6001600201", /PUSH1 0x01[\s\S]*PUSH1 0x02[\s\S]*ADD/]],
	namehash: [["vitalik.eth", "0xee6c4522aab0003e8d14cd40a6af439055fd2577951148c14b6cea9a53475835"]],
}
/** Commands that query a chain or OpenChain. The devnet cases and `src/cli/commands` cover their answers. */
const online = [
	...["4byte", "4byte-event", "resolve-name", "lookup-address"],
	...["block-number", "chain-id", "balance", "nonce", "code", "storage", "block", "tx", "receipt", "logs"],
	...["gas-price", "base-fee", "call", "estimate", "send", "rpc", "find-block"],
]

describe("README quick start", () => {
	it.each(["sig", "from-wei", "to-hex"])("prints the documented result of chop %s", async (name) => {
		const { args, printed } = step(name)
		expect(printed).toHaveLength(1)
		expect(await ok(args)).toBe(printed[0])
	})

	it("hashes, encodes and decodes the documented transfer", async () => {
		expect(await ok(step("keccak").args)).toMatch(/^0xa9059cbb/)
		const recipient = "0x1111111111111111111111111111111111111111"
		const encode = `calldata ${transfer} ${recipient} 42`
		const json = step("calldata-decode")
		const plain = quickStart.find(({ args }) => args === `calldata-decode ${transfer} "$call"`)
		if (!plain) throw new Error("Missing plain text transfer example")
		expect(json.args).toBe(`${plain.args} --json`)
		expect(firstBlock("## Quick Start")).toContain(`call=$(chop ${encode})\nchop ${json.args}`)

		const encoded = await ok(encode)
		expect(encoded).toBe(`0xa9059cbb${recipient.slice(2).padStart(64, "0")}${"2a".padStart(64, "0")}`)
		const output = await ok(json.args.replace('"$call"', encoded))
		expect(json.printed).toEqual([output])
		expect(JSON.parse(output)).toEqual({ name: "transfer", args: [recipient, "42"] })

		const lines = await ok(plain.args.replace('"$call"', encoded))
		expect(lines.split("\n")).toEqual(plain.printed)
		expect(plain.printed).toEqual(["transfer(address,uint256)", recipient, "42"])
	})
})

describe("README command reference", () => {
	it("lists only commands and flags the CLI has, and gives every one an answer here", async () => {
		expect([...new Set(reference.map(({ name }) => name))].sort()).toEqual([...Object.keys(answers), ...online].sort())
		const help = async (name: string) => (await runCli(`${name} --help`)).stdout
		// A known answer above already proves the other commands exist.
		const rows = reference.filter(({ flags, name }) => flags.length > 0 || online.includes(name))
		for (let at = 0; at < rows.length; at += 6) {
			const batch = rows.slice(at, at + 6)
			const pages = await Promise.all(batch.map(({ name }) => help(name)))
			for (const [index, { flags, name }] of batch.entries()) {
				expect(pages[index], `chop ${name} --help`).toContain(`$ ${name}`)
				for (const flag of flags) expect(pages[index], `chop ${name} ${flag}`).toContain(flag)
			}
		}
	}, 120_000)

	it.each(Object.keys(answers))("chop %s gives its known answer", async (name) => {
		for (const [args, output] of answers[name] as (typeof answers)[string]) {
			const printed = await ok(`${name} ${args}`)
			if (typeof output === "string") expect(printed, args).toBe(output)
			else expect(printed, args).toMatch(output)
		}
	})

	it("documents flags that chop node and chop compile have", async () => {
		for (const [heading, command] of [
			["### Local Devnet", "node"],
			["### Solidity Compiler", "compile"],
		] as const) {
			const flags = [...section(heading).matchAll(/^\| (`--(?:[^|\\]|\\.)*) \|/gm)].flatMap((row) =>
				[...(row[1] as string).matchAll(/--[a-z-]+/g)].map((flag) => flag[0]),
			)
			expect(flags.length).toBeGreaterThan(4)
			const page = (await runCli(`${command} --help`)).stdout
			for (const flag of flags) expect(page, `chop ${command} ${flag}`).toContain(flag)
		}
	})

	it("accepts the documented global options", async () => {
		expect(JSON.parse(await ok(`sig ${transfer} --json`))).toBeTruthy()
		expect(JSON.parse(await ok(`sig ${transfer} -j`))).toBeTruthy()
		expect(await ok("--version")).toContain(
			(JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version,
		)
		expect(await ok("-h")).toContain("chop")
	})
})

describe("README local devnet", () => {
	let port = 0
	let banner = ""
	let node: ChildProcess

	beforeAll(async () => {
		node = spawn("bun", ["run", "bin/chop.ts", ...step("node").args.split(" "), "--port", "0"], {
			env: { ...process.env, NO_COLOR: "1" },
			stdio: ["ignore", "pipe", "inherit"],
		})
		await new Promise<void>((resolve, reject) => {
			node.once("exit", (code) => reject(new Error(`chop node exited ${code}`)))
			node.stdout?.on("data", (text: Buffer) => {
				banner += text
				port = Number(/127\.0\.0\.1:(\d+)\s/.exec(banner)?.[1] ?? 0)
				if (port > 0) resolve()
			})
		})
	})
	afterAll(async () => {
		if (node.exitCode !== null) return
		const closed = once(node, "exit")
		node.kill()
		await closed
	})

	it("starts with the documented address and accounts", () => {
		const [listening, accounts] = step("node").printed as [string, string]
		expect(banner).toContain(listening.replace("8545", String(port)))
		expect(new Set(banner.match(/0x[0-9a-fA-F]{40}\b/g)).size).toBe(Number.parseInt(accounts, 10))
	})

	it("answers the documented queries, which need a URL even while a node runs", async () => {
		const bare = await runCli("block-number")
		expect(bare.exitCode).not.toBe(0)
		expect(`${bare.stdout}${bare.stderr}`).toContain("--rpc-url")
		const here = (args: string) => args.replace("8545", String(port))
		expect(await ok(here(step("balance").args))).toBe("10000000000000000000000")
		expect(await ok(here(step("block-number").args))).toBe("0")
		expect(await ok(`chain-id -r http://127.0.0.1:${port}`)).toMatch(/31337/)
		expect(await ok(`nonce ${vitalik} -r http://127.0.0.1:${port}`)).toBe("0")
		expect(await ok(`code ${vitalik} -r http://127.0.0.1:${port}`)).toBe("0x")
	})

	// Bun words the error itself; src/rpc/startup.test.ts checks the EADDRINUSE code.
	it("reports a taken port with the documented error", async () => {
		const taken = await runCli(`node --port ${port}`)
		expect(taken.exitCode).not.toBe(0)
		expect(`${taken.stdout}${taken.stderr}`).toMatch(/EADDRINUSE|port \d+ in use/)
	})

	it("listens on the documented port by default", async () => {
		const documented = (/default: (\d+)/.exec(section("### Local Devnet")) as RegExpExecArray)[1] as string
		expect(step("node").printed[0]).toContain(`:${documented}`)
		// A machine that already uses the port still names it, in the error.
		const child = spawn("bun", ["run", "bin/chop.ts", "node"], { stdio: ["ignore", "pipe", "pipe"] })
		const closed = once(child, "close")
		let printed = ""
		const named = new Promise<void>((resolve) => {
			for (const stream of [child.stdout, child.stderr]) {
				stream.on("data", (text: Buffer) => {
					printed += text
					if (/127\.0\.0\.1:\d+\s|port \d+ in use/.test(printed)) resolve()
				})
			}
		})
		const timer = setTimeout(() => child.kill(), 20_000)
		await Promise.race([named, closed])
		clearTimeout(timer)
		child.kill()
		await closed
		expect(printed).toMatch(new RegExp(`(127\\.0\\.0\\.1:|port )${documented}\\s`))
	})

	it("refuses browser requests and bodies over 1 MiB", async () => {
		const send = (body: string, headers: Record<string, string> = {}) =>
			fetch(`http://127.0.0.1:${port}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body,
			}).then(
				({ status }) => status,
				() => 0,
			)
		const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] })
		expect(await send(request)).toBe(200)
		expect(await send(request, { origin: "https://example.com" })).toBe(403)
		const padded = (bytes: number) => {
			const start = `${request.slice(0, -1)},"pad":"`
			return `${start}${"x".repeat(bytes - start.length - 2)}"}`
		}
		expect(await send(padded(1024 * 1024))).toBe(200)
		// The server may close the connection before the client has sent the whole body.
		expect([413, 0]).toContain(await send(padded(1024 * 1024 + 1)))
		expect(await send(request)).toBe(200)
	})
})

describe("README MCP server", () => {
	it("counts the tools, resources and prompts the server has", async () => {
		const counts = /exposes (\d+) tools, (\d+) resources, and (\d+) prompts/.exec(readme) as RegExpExecArray
		const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
		const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js")
		const client = new Client({ name: "readme", version: "1.0.0" })
		await client.connect(
			new StdioClientTransport({ command: "bun", args: ["run", "bin/chop-mcp.ts"], stderr: "ignore" }),
		)
		try {
			const tools = (await client.listTools()).tools.length
			const fixed = (await client.listResources()).resources.length
			const templates = (await client.listResourceTemplates()).resourceTemplates.length
			const prompts = (await client.listPrompts()).prompts.length
			expect([tools, fixed + templates, prompts]).toEqual(counts.slice(1, 4).map(Number))
		} finally {
			await client.close()
		}
	})
})
