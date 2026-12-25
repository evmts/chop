import { describe, it } from "@effect/vitest"
import { selector, topic } from "@tevm/voltaire/Keccak256"
import { Effect } from "effect"
import { expect } from "vitest"
import { compileSolidity } from "../compiler/compile.js"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

type Json = Record<string, unknown>

// Longer than 4096 bytes, so deploying and reading it needs memory to grow.
const NOTICE = "chop ".repeat(1000)
const SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
contract Token {
	event Transfer(address indexed from, address indexed to, uint256 value);
	error InsufficientBalance(uint256 available, uint256 required);
	string public name;
	mapping(address => uint256) public balanceOf;
	string public constant notice = "${NOTICE}";
	constructor(string memory name_, uint256 supply) {
		name = name_;
		balanceOf[msg.sender] = supply;
		emit Transfer(address(0), msg.sender, supply);
	}
	function transfer(address to, uint256 value) external returns (bool) {
		uint256 available = balanceOf[msg.sender];
		if (value > available) revert InsufficientBalance(available, value);
		balanceOf[msg.sender] = available - value;
		balanceOf[to] += value;
		emit Transfer(msg.sender, to, value);
		return true;
	}
	function digest(bytes calldata data) external pure returns (bytes32) {
		return keccak256(data);
	}
	function average(int256[] calldata values) external pure returns (int256 result) {
		for (uint256 i = 0; i < values.length; i++) result += values[i];
		result /= int256(values.length);
	}
}`

const word = (n: bigint | string) =>
	(typeof n === "string" ? n.slice(2) : BigInt.asUintN(256, n).toString(16)).padStart(64, "0")
const call = (signature: string, ...words: readonly (bigint | string)[]) =>
	`${bytesToHex(selector(signature))}${words.map(word).join("")}`
/** Decode an ABI-encoded string return value. */
const decodeString = (hex: string) => {
	const bytes = hexToBytes(hex)
	return new TextDecoder().decode(bytes.subarray(64, 64 + Number(BigInt(bytesToHex(bytes.subarray(32, 64))))))
}

describe("Solidity contracts in the in-process devnet", () => {
	for (const optimize of [true, false]) {
		it.effect(`deploys, calls, reverts and traces a token compiled with optimize=${optimize}`, () =>
			Effect.gen(function* () {
				const rpc = methodRouter(yield* TevmNodeService)
				const [owner, recipient] = (yield* rpc("eth_accounts", [])) as [string, string]
				const compiled = yield* Effect.promise(() => compileSolidity({ inline: SOURCE }, { optimize, runs: 200 }))
				const token = compiled.contracts[0]
				if (!token) throw new Error("Token did not compile")

				const send = (tx: Json) =>
					rpc("eth_sendTransaction", [{ from: owner, ...tx }]).pipe(
						Effect.flatMap((hash) => rpc("eth_getTransactionReceipt", [hash])),
						Effect.map((receipt) => receipt as Json & { logs: Json[] }),
					)
				const name = "Chop Token"
				const nameWord = bytesToHex(new TextEncoder().encode(name)).padEnd(66, "0")
				const deployed = yield* send({
					data: `${token.bytecode}${[64n, 1000n, BigInt(name.length), nameWord].map(word).join("")}`,
				})
				const address = deployed.contractAddress as string
				const transferTopic = bytesToHex(topic("Transfer(address,address,uint256)"))
				expect(deployed).toMatchObject({
					status: "0x1",
					logs: [{ address, topics: [transferTopic, `0x${word(0n)}`, `0x${word(owner)}`], data: `0x${word(1000n)}` }],
				})
				expect(yield* rpc("eth_getCode", [address, "latest"])).toBe(token.deployedBytecode)

				const read = (data: string) => rpc("eth_call", [{ from: owner, to: address, data }, "latest"])
				const balanceOf = (account: string) => read(call("balanceOf(address)", account))
				expect(decodeString((yield* read(call("name()"))) as string)).toBe(name)
				expect(decodeString((yield* read(call("notice()"))) as string)).toBe(NOTICE)
				expect(yield* balanceOf(owner)).toBe(`0x${word(1000n)}`)
				// keccak256("abc")
				expect(yield* read(`${call("digest(bytes)", 32n, 3n)}616263`.padEnd(2 + 8 + 3 * 64, "0"))).toBe(
					"0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
				)
				// Signed division truncates toward zero: (-10 + 3) / 2 = -3
				expect(yield* read(call("average(int256[])", 32n, 2n, -10n, 3n))).toBe(`0x${word(-3n)}`)

				const transfer = (value: bigint) => ({ to: address, data: call("transfer(address,uint256)", recipient, value) })
				expect(yield* send(transfer(400n))).toMatchObject({
					status: "0x1",
					logs: [
						{ address, topics: [transferTopic, `0x${word(owner)}`, `0x${word(recipient)}`], data: `0x${word(400n)}` },
					],
				})
				expect(yield* balanceOf(owner)).toBe(`0x${word(600n)}`)
				expect(yield* balanceOf(recipient)).toBe(`0x${word(400n)}`)

				expect(yield* send(transfer(601n))).toMatchObject({ status: "0x0", logs: [] })
				expect(yield* balanceOf(owner)).toBe(`0x${word(600n)}`)
				expect(yield* rpc("debug_traceCall", [{ from: owner, ...transfer(601n) }])).toMatchObject({
					failed: true,
					returnValue: call("InsufficientBalance(uint256,uint256)", 600n, 601n),
				})
				expect(yield* rpc("eth_getLogs", [{ fromBlock: "earliest", topics: [transferTopic] }])).toHaveLength(2)
			}).pipe(Effect.provide(TevmNode.LocalTest())),
		)
	}
})
