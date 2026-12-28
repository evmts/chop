/**
 * Runs one Solidity workload on the packaged `chop node` and on Anvil, and requires the same
 * results: status, gas, logs, created addresses, storage, balances, return data and revert data.
 */
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { hash as keccak256 } from "@tevm/voltaire/Keccak256"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { bytesToHex } from "../src/evm/conversions.js"

const cli = resolve("dist/bin/chop.js")

const source = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract Token {
	event Transfer(address indexed from, address indexed to, uint256 value);
	error Short(uint256 have, uint256 want);
	mapping(address => uint256) public balanceOf;
	address public owner = msg.sender;
	constructor() payable {}
	function mint(address to, uint256 value) external { balanceOf[to] += value; emit Transfer(address(0), to, value); }
	function burn(uint256 value) external {
		emit Transfer(msg.sender, address(0), value);
		uint256 have = balanceOf[msg.sender];
		balanceOf[msg.sender] = 0;
		if (have < value) revert Short(have, value);
		balanceOf[msg.sender] = have - value;
	}
}

library Counting {
	function bump(uint256[2] storage slots) external returns (address) { slots[1] += 1; return msg.sender; }
}

contract Once {
	constructor() payable { selfdestruct(payable(msg.sender)); }
}

contract Workload {
	event Step(string name, uint256 value);
	uint256[2] public counts;
	uint256 public word = 1;
	Token public token;
	address payable constant SINK = payable(address(bytes20(hex"dead00000000000000000000000000000000beef")));

	constructor() payable { token = new Token(); }
	receive() external payable {}

	function nested() external { token.mint(address(this), 100); token.burn(40); emit Step("nested", token.balanceOf(address(this))); }
	function create2() external returns (address made) {
		made = address(new Token{salt: bytes32(uint256(7)), value: 3}());
		emit Step("code", made.code.length);
		require(Token(made).owner() == address(this) && made.balance == 3);
	}
	function caught() external {
		word = 5;
		try token.burn(1e30) { revert("burned"); }
		catch (bytes memory reason) { emit Step("caught", reason.length); }
	}
	function uncaught() external { word = 9; token.burn(1e30); }
	function halts() external { word = 9; assert(false); }
	function invalid() external { word = 9; assembly { invalid() } }
	function pay() external { (bool ok,) = SINK.call{value: 11}(""); require(ok); }
	function refund() external { word = 0; delete counts; }
	function delegated() external { require(Counting.bump(counts) == msg.sender); }
	function destroyed() external { Once once = new Once{value: 2}(); emit Step("destroyed", address(once).balance); }
	function guarded() external { (bool ok,) = address(token).staticcall(abi.encodeCall(Token.mint, (address(this), 1))); require(!ok); }
	function drained() external { (bool ok,) = address(this).call{gas: 50000}(abi.encodeCall(this.invalid, ())); require(!ok); word = 6; }
	function precompiles() external returns (bytes32 mixed) {
		bytes32 digest = sha256("chop");
		address signer = ecrecover(digest, 27, bytes32(uint256(1)), bytes32(uint256(2)));
		(bool ok, bytes memory power) = address(5).staticcall(abi.encode(32, 32, 32, 3, 200, 1000007));
		require(ok);
		(ok,) = address(8).staticcall("");
		require(ok);
		mixed = keccak256(abi.encode(digest, signer, ripemd160("chop"), power));
		emit Step("mixed", uint256(mixed));
	}
	function wide() external pure returns (bytes memory data) { data = new bytes(20000); data[19999] = 0x01; }
	function codes() external view returns (bytes32 token_, bytes32 sender, bytes32 nobody, uint256 size) {
		return (address(token).codehash, msg.sender.codehash, address(0x1234567890).codehash, address(token).code.length);
	}
}`

interface Receipt {
	readonly status: string
	readonly gasUsed: string
	readonly contractAddress: string | null
	readonly logs: readonly { address: string; topics: string[]; data: string }[]
}

interface Trace {
	readonly failed: boolean
	readonly gas: string | number
	readonly structLogs: readonly Record<"depth" | "pc" | "op" | "gas" | "gasCost", string | number>[]
}

type Reply = { readonly result?: unknown; readonly error?: { readonly code: number; readonly data?: unknown } }

const launch = async (command: string, args: readonly string[]) => {
	const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] })
	let output = ""
	const url = await new Promise<string>((done, fail) => {
		const read = (chunk: unknown) => {
			output += String(chunk)
			const port = output.match(/Listening on (?:http:\/\/)?127\.0\.0\.1:(\d+)/)?.[1]
			if (port) done(`http://127.0.0.1:${port}`)
		}
		child.stdout.on("data", read)
		child.stderr.on("data", read)
		child.once("error", fail)
		child.once("exit", (code) => fail(new Error(`${command} exited ${code}: ${output}`)))
	})
	const request = async (method: string, params: readonly unknown[] = []): Promise<Reply> => {
		const response = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		})
		return (await response.json()) as Reply
	}
	const rpc = async (method: string, params: readonly unknown[] = []): Promise<unknown> => {
		const reply = await request(method, params)
		if (reply.error) throw new Error(`${method}: ${JSON.stringify(reply.error)}`)
		return reply.result
	}
	const send = async (tx: Record<string, unknown>) => {
		const [from] = (await rpc("eth_accounts")) as string[]
		const hash = await rpc("eth_sendTransaction", [{ from, gas: "0x4c4b40", ...tx }])
		// Anvil mines shortly after it returns the hash.
		return vi.waitFor(async () => {
			const receipt = (await rpc("eth_getTransactionReceipt", [hash])) as Receipt | null
			if (!receipt) throw new Error(`${command} has no receipt for ${hash}`)
			return { hash, receipt }
		})
	}
	/** Steps as text, because Chop sends quantities as hex and Anvil sends numbers. */
	const trace = async (hash: unknown) => {
		const result = (await rpc("debug_traceTransaction", [hash])) as Trace
		return {
			failed: result.failed,
			gas: BigInt(result.gas),
			steps: result.structLogs.map(
				({ depth, pc, op, gas, gasCost }) =>
					// Anvil adds the gas that a creation forwards to its init code. Geth and Chop do not.
					`${depth}:${Number(pc)} ${op} gas=${Number(gas)} cost=${String(op).startsWith("CREATE") ? "?" : Number(gasCost)}`,
			),
		}
	}
	return { request, rpc, send, trace, stop: () => child.kill("SIGTERM") }
}

const selector = (name: string) => bytesToHex(keccak256(new TextEncoder().encode(`${name}()`))).slice(0, 10)
const outcome = ({ status, gasUsed, contractAddress, logs }: Receipt) => ({
	status,
	gasUsed: BigInt(gasUsed),
	contractAddress: contractAddress?.toLowerCase() ?? null,
	logs: logs.map(({ address, topics, data }) => ({ address: address.toLowerCase(), topics, data })),
})

describe("contract execution matches Anvil", { timeout: 60_000 }, () => {
	let chop: Awaited<ReturnType<typeof launch>>
	let anvil: Awaited<ReturnType<typeof launch>>
	let workload: string

	/** Send to both nodes and require the same outcome. */
	const both = async (tx: Record<string, unknown>) => {
		const ours = await chop.send(tx)
		const theirs = await anvil.send(tx)
		expect(outcome(ours.receipt)).toEqual(outcome(theirs.receipt))
		return { ...outcome(ours.receipt), hash: ours.hash, anvilHash: theirs.hash }
	}
	const same = async (method: string, params: readonly unknown[]) => {
		const ours = await chop.rpc(method, params)
		expect(ours).toEqual(await anvil.rpc(method, params))
		return ours
	}
	const settled = async () => {
		for (const slot of ["0x0", "0x1", "0x2", "0x3"]) await same("eth_getStorageAt", [workload, slot, "latest"])
		await same("eth_getBalance", [workload, "latest"])
		await same("eth_getTransactionCount", [workload, "latest"])
	}

	beforeAll(async () => {
		chop = await launch(process.execPath, [cli, "node", "--port", "0", "--accounts", "1"])
		anvil = await launch("anvil", ["--port", "0", "--accounts", "1", "--hardfork", "prague", "--steps-tracing"])
		const compile = (contract: string) =>
			execFileSync(
				process.execPath,
				[cli, "compile", "--source", source, "--format", "hex", "--contract", contract, "--optimize"],
				{ encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
			).trim()
		const library = await both({ data: compile("Counting") })
		expect(library.status).toBe("0x1")
		const code = compile("Workload").replace(/__\$[0-9a-f]{34}\$__/g, String(library.contractAddress).slice(2))
		const deployed = await both({ data: code, value: "0x64" })
		expect(deployed).toMatchObject({ status: "0x1" })
		workload = String(deployed.contractAddress)
	}, 60_000)

	afterAll(() => {
		chop?.stop()
		anvil?.stop()
	})

	it("deploys a contract whose constructor deploys another", async () => {
		await same("eth_getCode", [workload, "latest"])
		const token = String(await same("eth_call", [{ to: workload, data: selector("token") }, "latest"]))
		expect(await same("eth_getCode", [`0x${token.slice(-40)}`, "latest"])).not.toBe("0x")
		await settled()
	})

	it.each([
		["nested", 3],
		["create2", 1],
		["caught", 1],
		["pay", 0],
		["delegated", 0],
		["destroyed", 1],
		["guarded", 0],
		["drained", 0],
		["precompiles", 1],
		["refund", 0],
	] as const)("%s succeeds with the same effects", async (name, logs) => {
		const result = await both({ to: workload, data: selector(name) })
		expect(result.status).toBe("0x1")
		expect(result.logs).toHaveLength(logs)
		await settled()

		// The trace replays the original execution even though the state has moved on.
		const [ours, theirs] = await Promise.all([chop.trace(result.hash), anvil.trace(result.anvilHash)])
		expect(ours.gas).toBe(result.gasUsed)
		expect(ours).toEqual(theirs)
		expect(ours.steps.filter((step) => step.includes(" LOG")).length).toBeGreaterThanOrEqual(logs)
	})

	it.each(["uncaught", "halts", "invalid"])("%s fails and rolls everything back", async (name) => {
		const result = await both({ to: workload, data: selector(name), gas: "0x30d40" })
		expect(result).toMatchObject({ status: "0x0", logs: [] })
		await settled()
	})

	it("serves nested logs through eth_getLogs", async () => {
		const filter = { fromBlock: "0x0", toBlock: "latest", topics: [selectorTopic("Transfer(address,address,uint256)")] }
		const logs = (await chop.rpc("eth_getLogs", [filter])) as Receipt["logs"]
		expect(logs).toHaveLength(((await anvil.rpc("eth_getLogs", [filter])) as unknown[]).length)
		expect(logs.length).toBeGreaterThan(0)
	})

	it("returns a payload larger than 4 KiB and the same code hashes", async () => {
		const [from] = (await chop.rpc("eth_accounts")) as string[]
		const wide = await same("eth_call", [{ from, to: workload, data: selector("wide") }, "latest"])
		expect(String(wide).length).toBeGreaterThan(40_000)
		await same("eth_call", [{ from, to: workload, data: selector("codes") }, "latest"])
	})

	it("returns nested custom error data from eth_call", async () => {
		const call = [{ to: workload, data: selector("uncaught") }, "latest"]
		const ours = (await chop.request("eth_call", call)).error
		expect(ours).toMatchObject({ code: 3, data: (await anvil.request("eth_call", call)).error?.data })
		expect(String(ours?.data)).toMatch(/^0x[0-9a-f]{136}$/)
	})

	it("rejects a simulated transfer the caller cannot fund", async () => {
		const call = [{ from: `0x${"77".repeat(20)}`, to: workload, value: "0x5" }, "latest"]
		const [ours, theirs] = await Promise.all([chop.request("eth_call", call), anvil.request("eth_call", call)])
		expect(ours.error).toBeDefined()
		expect(theirs.error).toBeDefined()
	})

	it("verifies a KZG proof", async () => {
		// A constant zero blob: commitment and proof are the point at infinity, evaluated to zero at one.
		const infinity = `c0${"00".repeat(47)}`
		const digest = createHash("sha256").update(Buffer.from(infinity, "hex")).digest("hex")
		const claim = (value: string) =>
			`0x01${digest.slice(2)}${"1".padStart(64, "0")}${value.padStart(64, "0")}${infinity}${infinity}`
		const to = `0x${"00".repeat(19)}0a`
		await same("eth_call", [{ to, data: claim("0") }, "latest"])
		await both({ to, data: claim("0") })
		await both({ to, data: claim("1") })
	})

	it("calls a precompile directly", async () => {
		await same("eth_call", [{ to: `0x${"00".repeat(19)}02`, data: "0x63686f70" }, "latest"])
		await both({ to: `0x${"00".repeat(19)}02`, data: "0x63686f70", value: "0x1" })
	})

	it.each(["nested", "drained", "caught", "refund"])("estimates a gas limit that is enough for %s", async (name) => {
		const [from] = (await chop.rpc("eth_accounts")) as string[]
		const tx = { from, to: workload, data: selector(name) }
		const estimate = BigInt((await chop.rpc("eth_estimateGas", [tx])) as string)
		const { receipt } = await chop.send({ ...tx, gas: `0x${estimate.toString(16)}` })
		expect(receipt.status).toBe("0x1")
		await anvil.send(tx)
	})
})

const selectorTopic = (signature: string) => bytesToHex(keccak256(new TextEncoder().encode(signature)))
