/**
 * Runs one Solidity workload on the packaged `chop node` and on Anvil, and requires the same
 * results: status, gas, logs, created addresses, storage, balances, return data and revert data.
 */
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { hash as keccak256 } from "@tevm/voltaire/Keccak256"
import { addr, authorization } from "micro-eth-signer"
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
	function probe(address to, bytes calldata input) external view returns (bool ok, uint256 spent, bytes memory output) {
		uint256 before = gasleft();
		(ok, output) = to.staticcall{gas: 1_000_000}(input);
		spent = before - gasleft();
	}
	function wide() external pure returns (bytes memory data) { data = new bytes(20000); data[19999] = 0x01; }
	function codes() external view returns (bytes32 token_, bytes32 sender, bytes32 nobody, uint256 size) {
		return (address(token).codehash, msg.sender.codehash, address(0x1234567890).codehash, address(token).code.length);
	}
}`

interface Receipt {
	readonly status: string
	readonly type: string
	readonly gasUsed: string
	readonly contractAddress: string | null
	readonly logsBloom: string
	readonly blockHash: string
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
	const mined = async (hash: unknown) => {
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
	const send = async (tx: Record<string, unknown>) => {
		const [from] = (await rpc("eth_accounts")) as string[]
		return mined(await rpc("eth_sendTransaction", [{ from, gas: "0x4c4b40", ...tx }]))
	}
	const sendRaw = async (raw: unknown) => mined(await rpc("eth_sendRawTransaction", [raw]))
	return { url, request, rpc, send, sendRaw, trace, stop: () => child.kill("SIGTERM") }
}

const selector = (name: string, types = "") =>
	bytesToHex(keccak256(new TextEncoder().encode(`${name}(${types})`))).slice(0, 10)
const word = (value: number) => `0x${value.toString(16).padStart(64, "0")}`
const outcome = ({ status, gasUsed, contractAddress, logs, logsBloom }: Receipt) => ({
	logsBloom,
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
		// Indexers skip a block whose bloom rules out their contract.
		for (const [node, { receipt }] of [[chop, ours] as const, [anvil, theirs] as const]) {
			expect(await node.rpc("eth_getBlockByHash", [receipt.blockHash, false])).toMatchObject({
				logsBloom: receipt.logsBloom,
			})
		}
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

	it("pays a refund that brings the total below the intrinsic gas", async () => {
		// Clears slot 0. The access list pays for the cold slot in advance, so the refund exceeds what the code uses.
		const to = `0x${"c1ea".repeat(10)}`
		const slot = word(0)
		for (const { rpc } of [chop, anvil]) {
			await rpc("anvil_setCode", [to, "0x5f5f5500"])
			await rpc("anvil_setStorageAt", [to, slot, word(1)])
		}
		const { gasUsed } = await both({ to, accessList: [{ address: to, storageKeys: [slot] }] })
		expect(gasUsed).toBe(21_000n + 2_400n + 1_900n + 2_904n - 4_800n)
	})

	describe("named tracers", () => {
		const names = [
			"nested",
			"create2",
			"caught",
			"uncaught",
			"halts",
			"invalid",
			"pay",
			"refund",
			"delegated",
			"destroyed",
			"guarded",
			"drained",
			"precompiles",
			"wide",
		]
		const tracers = [
			{ tracer: "callTracer", tracerConfig: { withLog: true } },
			{ tracer: "callTracer", tracerConfig: { onlyTopCall: true } },
			// Anvil always lists accounts that were empty before. Geth and Chop do so on request.
			{ tracer: "prestateTracer", tracerConfig: { includeEmpty: true } },
			{ tracer: "prestateTracer", tracerConfig: { diffMode: true } },
		]

		/** Use Geth's names for errors, and skip the indexes, which Anvil also gives to logs that were rolled back. */
		const geth = (key: string, value: unknown) =>
			key === "index" ? undefined : key === "error" ? (errors.get(value) ?? value) : value
		const errors = new Map<unknown, string>([
			["StateChangeDuringStaticCall", "write protection"],
			["StackUnderflow", "stack underflow"],
			["CreateCollision", "contract address collision"],
			["CreateContractStartingWithEF", "invalid code: must not begin with 0xef"],
			["invalid opcode", "invalid opcode: opcode 0xc not defined"],
		])
		/** Leave out what the nodes report differently on purpose, and return the gas. */
		const traced = async (node: typeof chop, method: string, params: readonly unknown[]) => {
			const { gas, ...rest } = (await node.rpc(method, params)) as Record<string, Record<string, unknown>>
			// Anvil keeps a selfdestruct below the top call even when only that call is wanted.
			if (JSON.stringify(params).includes("onlyTopCall")) delete rest.calls
			// Chop records no account for the block producer.
			for (const accounts of [rest, rest.pre ?? {}, rest.post ?? {}]) delete accounts[`0x${"0".repeat(40)}`]
			for (const [address, account] of Object.entries(rest.pre ?? {})) {
				if (JSON.stringify(account) === '{"balance":"0x0"}') delete rest.pre?.[address]
			}
			return { gas: Number(gas), rest: JSON.parse(JSON.stringify(rest), geth) }
		}

		/** Trace a call and the same transaction on both nodes. */
		const compare = async (tx: { to?: string; data: string }) => {
			const [from] = (await chop.rpc("eth_accounts")) as string[]
			for (const node of [chop, anvil]) {
				await node.rpc("anvil_setBalance", [from, "0x3635c9adc5dea00000"])
				await node.rpc("anvil_setNextBlockBaseFeePerGas", ["0x3b9aca00"])
			}
			const bytes = Buffer.from(tx.data.slice(2), "hex")
			const words = tx.to ? 0 : 32_000 + 2 * Math.ceil(bytes.length / 32)
			const intrinsic = bytes.reduce((sum, byte) => sum + (byte ? 16 : 4), 21_000 + words)
			const check = async (method: string, gas: number, ours: readonly unknown[], theirs = ours) => {
				for (const options of tracers) {
					const [mine, reference] = await Promise.all([
						traced(chop, method, [...ours, options]),
						traced(anvil, method, [...theirs, options]),
					])
					expect.soft(mine.rest, `${tx.data} ${method} ${JSON.stringify(options)}`).toEqual(reference.rest)
					if (options.tracer !== "callTracer") continue
					// Like Geth, Chop reports the limit of the transaction. Anvil leaves out the intrinsic gas.
					expect.soft(mine.gas).toBe(gas)
					expect.soft(reference.gas).toBe(gas - intrinsic)
				}
			}
			await check("debug_traceCall", 8_000_000, [{ from, ...tx, gas: "0x7a1200" }, "latest"])
			const { hash, anvilHash } = await both({ ...tx, maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x1" })
			await check("debug_traceTransaction", 5_000_000, [hash], [anvilHash])
		}

		it.each(names)("trace %s", (name) => compare({ to: workload, data: selector(name) }))

		const beef = `73${"be".repeat(20)}`
		const rich = `6f${"ff".repeat(16)}`
		it.each([
			["a refused transfer", `5f5f60045f${rich}${beef}61fffff15000`],
			["a refused transfer with all gas", `5f5f60045f${rich}${beef}5af1`],
			["a refused creation", `60205f${rich}f05000`],
			["an undefined opcode", "0c"],
			["a wrong jump", "600356"],
			["an empty stack", "50"],
			["a selfdestruct", `${beef}ff`],
			["a static selfdestruct", "36600d575f5f60015f305afa005b5fff"],
			["a call that runs out of gas", "366010575f5f60015f5f3061fffff1005b601056"],
			["a creation that reverts", "625f5ffd5f526003601d5ff05000"],
			["a creation that deploys 0xef", "6760ef5f5360015ff35f52600860185ff05000"],
			["logs around a call", `5f5fa05f5f5f5f5f${beef}5af15f5fa000`],
			["a callcode", `5f5f5f5f6001${beef}5af200`],
		])("traces %s", async (_name, code) => {
			const to = `0x${"c0de".repeat(10)}`
			for (const node of [chop, anvil]) {
				await node.rpc("anvil_setCode", [to, `0x${code}`])
				await node.rpc("anvil_setBalance", [to, "0x5"])
			}
			await compare({ to, data: "0x" })
		})

		it.each(["0x60015f5560015ff3", "0x5f5ffd", "0x5fff"])("traces the creation %s", (data) => compare({ data }))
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

	it("runs every Prague precompile with valid and malformed input", async () => {
		const word = (value: bigint | number) => value.toString(16).padStart(64, "0")
		const words = (...values: (bigint | number)[]) => values.map(word).join("")
		const g2 = words(
			0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2n,
			0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6edn,
			0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975bn,
			0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daan,
		)
		const minusG1 = words(1, 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd45n)
		const blake = `${"48c9bdf267e6096a3ba7ca8485ae67bb2bf894fe72f36e3cf1361d5f3af54fa5"}${"d182e6ad7f520e511f6c3e2b8c68059b6bbd41fbabd9831f79217e1319cde05b"}${"616263".padEnd(256, "0")}${"03".padEnd(32, "0")}`
		const g1 = `${"0".repeat(32)}17f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb${"0".repeat(32)}08b3f481e3aaa0f1a09e30ed741d8ae4fcf5e095d5d00af600db18cb2c04b3edd03cc744a2888ae40caa232946c5e7e1`
		// The zero polynomial commits to the point at infinity and proves the value zero everywhere.
		const infinity = "c0".padEnd(96, "0")
		const valid: Record<number, string[]> = {
			1: [
				words(
					0x456e9aea5e197a1f1af7a3e85a3212fa4049a3ba34c2289b4c860fc0b0c64ef3n,
					28,
					0x9242685bf161793cc25603c231bc2f568eb630ea16aa137d2664ac8038825608n,
					0x4f8ae3bd7535248d0bd448298cc2e2071e56992d0774dc340c368ae950852adan,
				),
			],
			2: ["616263"],
			3: ["616263"],
			4: ["616263"],
			5: [
				`${words(1, 1, 1)}030507`,
				`${words(1, 32, 32)}03${words(2n ** 255n, 2n ** 255n - 19n)}`,
				words(0, 0, 0),
				words(1, 1, 0),
			],
			6: [words(1, 2, 1, 2), `${words(1, 2)}${minusG1}`, words(1, 1, 0, 0)],
			7: [words(1, 2, 3), words(1, 2, 0), words(1, 3, 1)],
			8: [`${words(1, 2)}${g2}${minusG1}${g2}`, `${words(1, 2)}${g2}`],
			9: [`0000000c${blake}01`, `00000000${blake}00`, `0000000c${blake}02`],
			10: [
				`01${createHash("sha256").update(infinity, "hex").digest("hex").slice(2)}${words(5, 0)}${infinity}${infinity}`,
			],
			11: [g1 + g1, "0".repeat(512), g1 + "0".repeat(256)],
			12: [g1 + word(3), g1 + word(3) + g1 + word(5)],
			13: ["0".repeat(1024)],
			14: ["0".repeat(576)],
			15: ["0".repeat(768), g1 + "0".repeat(512)],
			16: ["1".padStart(128, "0")],
			17: ["1".padStart(256, "0")],
		}
		// probe(address,bytes) forwards one million gas and returns the success flag, the gas spent and the output.
		const succeeded = new Set<number>()
		for (let precompile = 1; precompile <= 18; precompile++) {
			for (const input of [
				"",
				"00",
				"ff".repeat(31),
				"ff".repeat(200),
				"00".repeat(128),
				...(valid[precompile] ?? []),
			]) {
				const args = [
					word(precompile),
					word(64),
					word(input.length / 2),
					input.padEnd(Math.ceil(input.length / 64) * 64, "0"),
				]
				const data = `${selector("probe", "address,bytes")}${args.join("")}`
				const result = String(await same("eth_call", [{ to: workload, data, gas: "0x4c4b40" }, "latest"]))
				// A successful call with output returns more than the flag, the gas, an offset and a zero length.
				if (BigInt(result.slice(0, 66)) === 1n && result.length > 2 + 4 * 64) succeeded.add(precompile)
			}
		}
		// 0x12 is not a precompile.
		expect([...succeeded]).toEqual(Array.from({ length: 17 }, (_, i) => i + 1))
	})

	it.each([
		["legacy", { gasPrice: "0x77359400" }, "0x0"],
		["access list", { gasPrice: "0x77359400", accessList: true }, "0x1"],
		["fee market", { maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x1" }, "0x2"],
		[
			"fee market with an access list",
			{ maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x0", accessList: true },
			"0x2",
		],
	] as const)("accepts a signed %s transaction", async (_name, fees, type) => {
		// Anvil signs, so the encoding, signature and hash come from another implementation.
		const [from] = (await anvil.rpc("eth_accounts")) as string[]
		const nonce = await same("eth_getTransactionCount", [from, "latest"])
		const slot = `0x${"2".padStart(64, "0")}`
		const accessList = "accessList" in fees ? { accessList: [{ address: workload, storageKeys: [slot] }] } : {}
		const tx = {
			from,
			to: workload,
			data: selector("nested"),
			gas: "0x4c4b40",
			nonce,
			chainId: "0x7a69",
			...fees,
			...accessList,
		}
		const raw = await anvil.rpc("eth_signTransaction", [tx])
		const [ours, theirs] = await Promise.all([chop.sendRaw(raw), anvil.sendRaw(raw)])
		expect(ours.hash).toBe(theirs.hash)
		expect(ours.receipt.type).toBe(type)
		expect(outcome(ours.receipt)).toEqual(outcome(theirs.receipt))

		const signed = async (node: typeof chop) => {
			const found = (await node.rpc("eth_getTransactionByHash", [ours.hash])) as Record<string, unknown>
			const fields = [
				"hash",
				"type",
				"nonce",
				"from",
				"to",
				"gas",
				"value",
				"input",
				"chainId",
				"v",
				"r",
				"s",
				"accessList",
			]
			const caps = type === "0x2" ? ["maxFeePerGas", "maxPriorityFeePerGas"] : []
			return [...fields, ...caps].map((field) => [field, found[field]])
		}
		expect(await signed(chop)).toEqual(await signed(anvil))
	})

	it.each([
		["nested", 2],
		["caught", 2],
		["delegated", 2],
		["destroyed", 1],
		["precompiles", 0],
	] as const)("lists the same accesses for %s and charges what it reports", async (name, accounts) => {
		const [from] = (await anvil.rpc("eth_accounts")) as string[]
		const tx = { from, to: workload, data: selector(name), gas: "0x4c4b40", gasPrice: "0x77359400" }
		type Found = { accessList: { address: string; storageKeys: string[] }[]; gasUsed: string; error?: string }
		const list = async (node: typeof chop) => {
			const found = (await node.rpc("eth_createAccessList", [tx, "latest"])) as Found
			const entries = found.accessList.map(({ address, storageKeys }) => `${address} ${[...storageKeys].sort()}`)
			return { ...found, entries: entries.sort() }
		}
		const ours = await list(chop)
		expect(ours.entries).toEqual((await list(anvil)).entries)
		expect(ours.entries).toHaveLength(accounts)
		expect(ours.error).toBeUndefined()

		// Both nodes charge the reported gas once the transaction carries the list.
		const sent = await both({ ...tx, accessList: ours.accessList })
		expect(sent).toMatchObject({ status: "0x1", gasUsed: BigInt(ours.gasUsed) })
	})

	it("signs messages, typed data and every transaction type with the same bytes", async () => {
		const [from] = (await same("eth_accounts", [])) as string[]
		await same("personal_sign", ["0x68656c6c6f", from])
		await same("eth_sign", [from, "0x"])
		const person = [
			{ name: "name", type: "string" },
			{ name: "wallet", type: "address" },
		]
		const mail = [
			{ name: "from", type: "Person" },
			{ name: "to", type: "Person[]" },
			{ name: "id", type: "bytes32" },
			{ name: "data", type: "bytes" },
			{ name: "delta", type: "int64" },
			{ name: "urgent", type: "bool" },
		]
		const cow = { name: "Cow", wallet: "0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826" }
		const message = { from: cow, to: [cow, cow], id: word(7), data: "0xc0de", delta: "-5", urgent: true }
		const types = { Person: person, Mail: mail }
		const EIP712Domain = [
			{ name: "name", type: "string" },
			{ name: "version", type: "string" },
			{ name: "chainId", type: "uint256" },
			{ name: "verifyingContract", type: "address" },
		]
		const domain = { name: "Ether Mail", version: "1", chainId: 31337, verifyingContract: workload }
		const typed = { types: { EIP712Domain, ...types }, primaryType: "Mail", domain, message }
		await same("eth_signTypedData_v4", [from, typed])
		await same("eth_signTypedData_v4", [from, JSON.stringify(typed)])

		const accessList = [{ address: workload, storageKeys: [word(2)] }]
		const base = { from, to: workload, data: "0x1234", value: "0x7", gas: "0x5208", nonce: "0x9", chainId: "0x7a69" }
		for (const fields of [
			{ gasPrice: "0x77359400" },
			{ gasPrice: "0x77359400", accessList },
			{ maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x1" },
			{ maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x0", accessList },
			{ maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x1", to: undefined },
		]) {
			await same("eth_signTransaction", [{ ...base, ...fields }])
		}
		// A transaction that the node signs itself has the same hash too.
		const nonce = await same("eth_getTransactionCount", [from, "latest"])
		const full = {
			...base,
			data: selector("pay"),
			gas: "0x4c4b40",
			nonce,
			maxFeePerGas: "0x77359400",
			maxPriorityFeePerGas: "0x1",
		}
		const [ours, theirs] = await Promise.all([chop.send(full), anvil.send(full)])
		expect(ours.hash).toBe(theirs.hash)
	})

	it("serves cast with a private key that the node does not manage", async () => {
		// Development key 5. Both nodes start with one account.
		const key = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba"
		const sender = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"
		await chop.rpc("anvil_setBalance", [sender, "0xde0b6b3a7640000"])
		const output = execFileSync(
			"cast",
			["send", "--json", "--rpc-url", chop.url, "--private-key", key, workload, "nested()"],
			{ encoding: "utf8" },
		)
		expect(JSON.parse(output)).toMatchObject({ status: "0x1", type: "0x2", from: sender.toLowerCase() })
		expect(await chop.rpc("eth_getTransactionCount", [sender, "latest"])).toBe("0x1")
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

describe("state at a block matches Anvil", { timeout: 60_000 }, () => {
	const contract = `0x${"c0".repeat(20)}`
	const returning = (code: string) => `0x${code}60005260206000f3`
	let nodes: Awaited<ReturnType<typeof launch>>[] = []
	const same = async (method: string, ...params: unknown[]) => {
		const [ours, theirs] = await Promise.all(nodes.map((node) => node.rpc(method, params)))
		expect(ours, `${method} ${JSON.stringify(params)}`).toEqual(theirs)
		return ours
	}

	beforeAll(async () => {
		nodes = await Promise.all([
			launch(process.execPath, [cli, "node", "--port", "0", "--accounts", "2"]),
			launch("anvil", ["--port", "0", "--accounts", "2", "--hardfork", "prague"]),
		])
		for (const { rpc, send } of nodes) {
			// Stores calldata in slot 0, or returns slot 0 when there is none.
			await rpc("anvil_setCode", [contract, "0x3615600c57600035600055005b60005460005260206000f3"])
			await rpc("evm_mine")
			for (const value of [11, 22]) await send({ to: contract, data: word(value) })
			await send({ to: contract, data: word(33), value: "0x5" })
			await rpc("anvil_setBalance", [contract, "0x9"])
			await rpc("evm_mine")
			await send({ to: contract, data: word(44) })
		}
	}, 60_000)
	afterAll(() => {
		for (const { stop } of nodes) stop()
	})

	it("reads storage, balances, nonces, code and call results at every block", async () => {
		const [from] = (await same("eth_accounts")) as string[]
		const values = new Set()
		for (const block of ["earliest", "0x0", "0x1", "0x2", "0x3", "0x4", "0x5", "0x6", "latest", "pending"]) {
			values.add(await same("eth_getStorageAt", contract, "0x0", block))
			await same("eth_call", { to: contract }, block)
			await same("eth_getBalance", contract, block)
			await same("eth_getTransactionCount", from, block)
			await same("eth_getCode", contract, block)
		}
		expect(values.size).toBe(5)
		await same("eth_call", { to: contract }, { blockNumber: "0x3" })
	})

	it("rejects a block that does not exist with the same code", async () => {
		for (const node of nodes) {
			expect((await node.request("eth_getBalance", [contract, "0x99"])).error?.code).toBe(-32602)
		}
	})

	it("applies state and block overrides", async () => {
		const to = `0x${"e0".repeat(20)}`
		await same("eth_call", { to: contract }, "latest", { [contract]: { stateDiff: { [word(0)]: word(77) } } })
		await same("eth_call", { to: contract }, "latest", { [contract]: { state: { [word(1)]: word(77) } } })
		await same("eth_call", { to }, "0x2", { [to]: { code: returning("47"), balance: "0x7b" } })
		// The value stays above the gas that a call needs, because it also replaces the block gas limit.
		for (const [opcode, field] of [
			["43", "number"],
			["42", "time"],
			["45", "gasLimit"],
			["48", "baseFee"],
			["44", "random"],
		] as const) {
			const header = { [field]: field === "random" ? word(999_999) : "0xf423f" }
			const code = { [to]: { code: returning(opcode) } }
			expect(await same("eth_call", { to }, "latest", code, header)).toBe(word(999_999))
		}
	})

	it("reads the pool, receipts and raw transactions alike", async () => {
		const [from, to] = (await same("eth_accounts")) as string[]
		await same("eth_syncing")
		await same("eth_blobBaseFee")
		await same("eth_getUncleCountByBlockNumber", "0x1")
		await same("eth_getBlockReceipts", "0x99")
		await same("txpool_status")
		const nonce = Number(await same("eth_getTransactionCount", from, "latest"))
		const fees = { gas: "0x5208", maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x1" }
		const tx = (offset: number) => ({ from, to, value: "0x1", nonce: `0x${(nonce + offset).toString(16)}`, ...fees })
		const filters = await Promise.all(nodes.map(({ rpc }) => rpc("eth_newPendingTransactionFilter")))
		const changes = () => Promise.all(nodes.map(({ rpc }, i) => rpc("eth_getFilterChanges", [filters[i]])))
		for (const { rpc } of nodes) await rpc("evm_setAutomine", [false])
		const hashes = [await same("eth_sendTransaction", tx(0)), await same("eth_sendTransaction", tx(1))]
		expect(await changes()).toEqual([hashes, hashes])
		expect(await changes()).toEqual([[], []])
		await same("txpool_status")
		await same("txpool_inspect")
		await same("eth_getRawTransactionByHash", hashes[0])
		for (const { rpc } of nodes) await rpc("evm_mine")
		await same("txpool_content")
		const receipts = await Promise.all(
			nodes.map(async ({ rpc }) => {
				const found = (await rpc("eth_getBlockReceipts", ["latest"])) as Record<string, string>[]
				return found.map(({ transactionHash, transactionIndex, gasUsed, cumulativeGasUsed, status, type }) =>
					[transactionHash, transactionIndex, status, type].concat(
						String(BigInt(gasUsed ?? 0)),
						String(BigInt(cumulativeGasUsed ?? 0)),
					),
				)
			}),
		)
		expect(receipts[0]).toEqual(receipts[1])
		expect(receipts[0]).toHaveLength(2)
		for (const { rpc } of nodes) await rpc("evm_setAutomine", [true])
	})

	it("reports the same transaction fields alike, so that Foundry can replay them", async () => {
		const [from, to] = (await same("eth_accounts")) as string[]
		for (const fees of [{}, { gasPrice: "0x77359400" }, { gasPrice: "0x77359400", type: "0x1" }]) {
			const fields = await Promise.all(
				nodes.map(async ({ rpc }) => {
					const hash = await rpc("eth_sendTransaction", [{ from, to, value: "0x1", gas: "0x5208", ...fees }])
					const mined = await vi.waitFor(async () => {
						const tx = (await rpc("eth_getTransactionByHash", [hash])) as Record<string, unknown>
						expect(tx.blockHash).not.toBeNull()
						return tx
					})
					return { hash: String(hash), names: Object.keys(mined).sort() }
				}),
			)
			expect(fields[0]?.names).toEqual(fields[1]?.names)
			const replay = execFileSync("cast", ["run", fields[0]?.hash ?? "", "--rpc-url", nodes[0]?.url ?? ""])
			expect(replay.toString()).toContain("Transaction successfully executed")
		}
	})

	it("queues transactions that arrive out of order alike", async () => {
		const [from, to] = (await same("eth_accounts")) as string[]
		const nonce = Number(await same("eth_getTransactionCount", from, "latest"))
		const sign = (offset: number, maxFeePerGas = "0x77359400") =>
			same("eth_signTransaction", {
				...{ from, to, value: "0x1", nonce: `0x${(nonce + offset).toString(16)}`, chainId: "0x7a69" },
				...{ gas: "0x5208", maxFeePerGas, maxPriorityFeePerGas: maxFeePerGas === "0x77359400" ? "0x1" : "0x2" },
			})
		const third = await same("eth_sendRawTransaction", await sign(2))
		const replaced = await same("eth_sendRawTransaction", await sign(1))
		await same("txpool_status")
		// Anvil counts these as queued but lists them as pending. Geth lists them as queued.
		for (const method of ["txpool_content", "txpool_inspect"]) {
			const [ours, theirs] = (await Promise.all(nodes.map(({ rpc }) => rpc(method)))) as Record<string, object>[]
			expect(ours).toEqual({ pending: {}, queued: theirs?.pending })
		}
		const second = await same("eth_sendRawTransaction", await sign(1, "0x77359800"))
		// Anvil still finds the transaction that was replaced. The pool of Geth forgets it.
		expect(await nodes[0]?.rpc("eth_getTransactionByHash", [replaced])).toBeNull()
		await same("eth_getTransactionReceipt", second)
		expect(await nodes[0]?.rpc("txpool_status")).toEqual({ pending: "0x0", queued: "0x2" })
		const cheap = await sign(1, "0x77359401")
		for (const { rpc } of nodes) await expect(rpc("eth_sendRawTransaction", [cheap])).rejects.toThrow("underpriced")

		const first = await same("eth_sendRawTransaction", await sign(0))
		for (const { rpc } of nodes) {
			await vi.waitFor(async () => {
				for (const hash of [first, second, third]) {
					expect(await rpc("eth_getTransactionReceipt", [hash])).toMatchObject({ status: "0x1" })
				}
			})
		}
		expect(await nodes[0]?.rpc("txpool_status")).toEqual({ pending: "0x0", queued: "0x0" })
		expect(await same("eth_getTransactionCount", from, "latest")).toBe(`0x${(nonce + 3).toString(16)}`)
	})

	it("simulate calls alike", async () => {
		const [from, to] = (await same("eth_accounts")) as [string, string]
		const [register, forward, reverts] = ["c1", "c2", "c3"].map((byte) => `0x${byte.repeat(20)}`) as [
			string,
			string,
			string,
		]
		const stateOverrides = {
			// Stores the first word of calldata in slot 0 and logs it. Without calldata it returns slot 0.
			[register]: { code: "0x36600c575f545f5260205ff35b5f35805f555f5fa100" },
			// Sends its value on to an account, then logs.
			[forward]: { code: `0x5f5f5f5f3473${to.slice(2)}5af15060075f5fa100` },
			[reverts]: { code: "0x5f5ffd" },
		}
		const blocks = [
			{ stateOverrides, calls: [{ from, to: register, data: word(5) }, { to: register }, { to: reverts }] },
			{ calls: [{ to: register }, { from, to: forward, value: "0x5" }, { from, to, value: "0x1" }] },
			{
				calls: [
					{ from, to: register, data: word(0) },
					{ from, data: "0x60015f5360015ff3" },
				],
			},
		]
		type Call = { returnData: string; gasUsed: string; status: string; logs: Record<string, unknown>[] }
		for (const traceTransfers of [false, true]) {
			const [ours, theirs] = await Promise.all(
				nodes.map(async ({ rpc }) => {
					const result = await rpc("eth_simulateV1", [{ blockStateCalls: blocks, traceTransfers }, "latest"])
					return (result as { gasUsed: string; calls: Call[] }[]).map(({ gasUsed, calls }) => ({
						gasUsed,
						calls: calls.map(({ returnData, gasUsed, status, logs }) => ({
							...{ returnData, gasUsed, status },
							logs: logs.map(({ address, topics, data }) => ({ address, topics, data })),
						})),
					}))
				}),
			)
			expect(ours).toEqual(theirs)
			expect(ours?.[1]?.calls[1]?.logs).toHaveLength(traceTransfers ? 3 : 1)
		}
	})

	it("fail with the codes and words that clients look for", async () => {
		const [from, to] = (await same("eth_accounts")) as [string, string]
		const [reverts, silent] = [`0x${"e1".repeat(20)}`, `0x${"e2".repeat(20)}`]
		// Error(string) with "nope", copied to memory from offset 10.
		const reason = `08c379a0${word(32).slice(2)}${word(4).slice(2)}${Buffer.from("nope").toString("hex").padEnd(64, "0")}`
		for (const { rpc } of nodes) {
			await rpc("anvil_setCode", [reverts, `0x6064600a5f3960645ffd${reason}`])
			await rpc("anvil_setCode", [silent, "0x5f5ffd"])
			await rpc("eth_sendTransaction", [{ from, to, value: "0x1" }])
		}
		const tx = { from, to, value: "0x1" }
		const cases: [method: string, params: unknown[], words: string, code?: number][] = [
			["eth_call", [{ to: reverts }, "latest"], "execution reverted: nope"],
			["eth_estimateGas", [{ to: reverts }], "execution reverted: nope"],
			["eth_call", [{ to: silent }, "latest"], "execution reverted"],
			["eth_estimateGas", [{ to: silent }], "execution reverted"],
			["eth_sendTransaction", [{ ...tx, value: `0x${"f".repeat(40)}` }], "insufficient funds"],
			["eth_sendTransaction", [{ ...tx, nonce: "0x0" }], "nonce too low"],
			[
				"eth_sendTransaction",
				[{ ...tx, maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1" }],
				"max fee per gas less than block base fee",
			],
			[
				"eth_sendTransaction",
				[{ ...tx, maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x77359401" }],
				"max priority fee per gas higher than max fee per gas",
			],
			// Anvil uses the generic -32000 here.
			["eth_sendTransaction", [{ ...tx, gas: "0x10" }], "intrinsic gas too low", -32000],
			["eth_sendTransaction", [{ ...tx, from: reverts }], ""],
			["eth_sendRawTransaction", ["0x1234"], ""],
			["eth_getBalance", ["0x12", "latest"], ""],
			["eth_getBalance", [], ""],
			["eth_getBlockByNumber", ["zz", false], ""],
			["eth_nope", [], ""],
		]
		for (const [method, params, words, reference] of cases) {
			const [ours, theirs] = await Promise.all(
				nodes.map(
					async ({ request }) =>
						(await request(method, params)).error as { code: number; message: string; data?: unknown },
				),
			)
			expect(theirs, method).toMatchObject({ code: reference ?? ours?.code })
			expect(ours?.data, method).toEqual(theirs?.data)
			for (const error of [ours, theirs]) expect(error?.message.toLowerCase()).toContain(words)
			expect(ours?.message).not.toMatch(/^\w*Error/)
			if (reference) expect(ours?.code).toBe(-32003)
		}
	})

	describe("set-code transactions", () => {
		// Stores the first word of its calldata in slot 0. Without calldata it returns the slot, and with one byte it reverts.
		const wallet = `0x${"7a".repeat(20)}`
		const program = "3680600d575f545f5260205ff35b600114601957" + "5f355f55005b5f5ffd"
		const keys = [11, 12, 13].map((value) => word(value))
		const signer = (key: string) => addr.fromPrivateKey(key).toLowerCase()
		const authorize = (key: string, nonce: number, address = wallet, chainId = 31337n) => {
			const { r, s, yParity } = authorization.sign({ chainId, address, nonce: BigInt(nonce) }, key, false)
			const hex = (value: bigint | number) => `0x${value.toString(16)}`
			return { chainId: hex(chainId), address, nonce: hex(nonce), yParity: hex(yParity ?? 0), r: hex(r), s: hex(s) }
		}
		let from: string
		const fees = { gas: "0x493e0", maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x1" }

		/** Send to both nodes and require the same receipt, code, nonces and traces. */
		const send = async (tx: { to: string; data?: string; authorizationList: object[] }, accounts: string[]) => {
			const call = { from, ...fees, ...tx }
			for (const { rpc } of nodes) await rpc("anvil_setNextBlockBaseFeePerGas", ["0x3b9aca00"])
			const [estimate, reference] = await Promise.all(
				nodes.map(async ({ request }) => (await request("eth_estimateGas", [call])).result),
			)
			const hash = await same("eth_sendTransaction", { ...call, type: "0x4" })
			const receipts = await Promise.all(
				nodes.map(({ rpc }) =>
					vi.waitFor(async () => {
						const receipt = (await rpc("eth_getTransactionReceipt", [hash])) as Receipt | null
						if (!receipt) throw new Error("no receipt")
						return receipt
					}),
				),
			)
			const [ours, theirs] = receipts.map((receipt) => outcome(receipt))
			expect(ours).toEqual(theirs)
			for (const address of accounts) {
				await same("eth_getCode", address, "latest")
				await same("eth_getTransactionCount", address, "latest")
				await same("eth_getStorageAt", address, "0x0", "latest")
			}
			const [mine, other] = await Promise.all(
				nodes.map(async ({ rpc }) => {
					const calls = (await rpc("debug_traceTransaction", [hash, { tracer: "callTracer" }])) as Record<
						string,
						unknown
					>
					const tx = (await rpc("eth_getTransactionByHash", [hash])) as Record<string, unknown>
					return [
						{ ...calls, gas: undefined },
						{ ...tx, blockHash: undefined, blockNumber: undefined, gasPrice: undefined },
					]
				}),
			)
			expect(mine).toEqual(other)
			return {
				status: ours?.status,
				gasUsed: Number(ours?.gasUsed),
				estimate: Number(estimate),
				reference: Number(reference),
			}
		}

		beforeAll(async () => {
			;[from] = (await same("eth_accounts")) as [string]
			for (const { rpc } of nodes) {
				await rpc("anvil_setCode", [wallet, `0x${program}`])
				// Anvil pays the refund for an existing account even when there was none, so give each a balance.
				for (const key of keys) await rpc("anvil_setBalance", [signer(key), "0xde0b6b3a7640000"])
			}
		})

		it("delegate accounts, and run their code", async () => {
			const [first = "", second = ""] = keys
			const list = [authorize(first, 0), authorize(second, 0, wallet, 0n)]
			const accounts = [signer(first), signer(second)]
			const sent = await send({ to: signer(first), data: word(5), authorizationList: list }, accounts)
			expect(sent.status).toBe("0x1")
			expect(await same("eth_getCode", signer(first), "latest")).toBe(`0xef0100${wallet.slice(2)}`)
			expect(await same("eth_call", { to: signer(first) }, "latest")).toBe(word(5))
			// The estimate is the least that works, and the refund arrives only at the end.
			expect(sent.estimate).toBeGreaterThanOrEqual(sent.gasUsed)
			expect(Math.abs(sent.estimate - sent.reference)).toBeLessThan(sent.reference / 50)
		})

		it("keep the delegation when the call reverts, and take it back later", async () => {
			const key = keys[2] ?? ""
			const failed = await send({ to: signer(key), data: "0x01", authorizationList: [authorize(key, 0)] }, [
				signer(key),
			])
			expect(failed.status).toBe("0x0")
			expect(await same("eth_getCode", signer(key), "latest")).not.toBe("0x")
			const zero = `0x${"0".repeat(40)}`
			await send({ to: wallet, authorizationList: [authorize(key, 1, zero)] }, [signer(key)])
			expect(await same("eth_getCode", signer(key), "latest")).toBe("0x")
		})

		it("skip authorizations that do not apply", async () => {
			const key = keys[2] ?? ""
			const list = [authorize(key, 9), authorize(key, 2, wallet, 5n), { ...authorize(key, 2), r: "0x1" }]
			const { status } = await send({ to: wallet, authorizationList: list }, [signer(key)])
			expect(status).toBe("0x1")
			expect(await same("eth_getCode", signer(key), "latest")).toBe("0x")
			// The second one replaces the first.
			await send({ to: wallet, authorizationList: [authorize(key, 2), authorize(key, 3, signer(key))] }, [signer(key)])
		})

		it("let a sender delegate its own account", async () => {
			const key = keys[1] ?? ""
			const { Transaction } = await import("micro-eth-signer")
			const nonce = Number(await same("eth_getTransactionCount", signer(key), "latest"))
			for (const data of [word(6), "0x01"]) {
				const offset = data === "0x01" ? 2 : 0
				const item = authorization.sign(
					{ chainId: 31337n, address: wallet, nonce: BigInt(nonce + offset + 1) },
					key,
					false,
				)
				const tx = new Transaction("eip7702", {
					...{ chainId: 31337n, nonce: BigInt(nonce + offset), to: signer(key), value: 1n, data, gasLimit: 200_000n },
					...{ maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1n, accessList: [], authorizationList: [item] },
				})
				const hash = await same("eth_sendRawTransaction", tx.signBy(key, false).toHex())
				const [ours, theirs] = await Promise.all(
					nodes.map(({ rpc }) =>
						vi.waitFor(async () => outcome((await rpc("eth_getTransactionReceipt", [hash])) as Receipt)),
					),
				)
				expect(ours).toEqual(theirs)
				expect(await same("eth_getTransactionCount", signer(key), "latest")).toBe(
					`0x${(nonce + offset + 2).toString(16)}`,
				)
				await same("eth_getStorageAt", signer(key), "0x0", "latest")
			}
		})

		it("apply in simulations without changing anything", async () => {
			const key = word(14)
			const authorizationList = [authorize(key, 0)]
			const code = { [signer(key)]: { stateDiff: { [word(0)]: word(9) } } }
			const call = { from, to: signer(key), authorizationList }
			expect(await same("eth_call", call, "latest", code)).toBe(word(9))
			expect(await same("eth_getCode", signer(key), "latest")).toBe("0x")
		})
	})

	it("moves the clock alike", async () => {
		const start = 4_000_000_000
		// Both clocks also advance with real time, so allow a few seconds.
		const clock = async (expected: number) => {
			for (const { rpc } of nodes) {
				const { timestamp } = (await rpc("eth_getBlockByNumber", ["latest", false])) as { timestamp: string }
				expect(Number(timestamp)).toBeGreaterThanOrEqual(expected)
				expect(Number(timestamp)).toBeLessThan(expected + 15)
			}
		}
		const each = async (method: string, ...params: unknown[]) => {
			for (const { rpc } of nodes) await rpc(method, params)
		}
		await each("evm_mine", start)
		await clock(start)
		await each("evm_increaseTime", 3600)
		await each("evm_mine")
		await clock(start + 3600)
		await each("anvil_mine", "0x3", "0x64")
		await clock(start + 3900)
		await each("evm_setNextBlockTimestamp", start + 10_000)
		await each("evm_mine")
		await clock(start + 10_000)
		await each("evm_mine")
		await clock(start + 10_000)
		for (const { request } of nodes) {
			expect((await request("evm_setNextBlockTimestamp", [start])).error).toBeDefined()
			expect((await request("evm_mine", [start])).error).toBeDefined()
		}
		await each("anvil_setTime", start + 50_000)
		await each("evm_mine")
		await clock(start + 50_000)
	})
})

const selectorTopic = (signature: string) => bytesToHex(keccak256(new TextEncoder().encode(signature)))
