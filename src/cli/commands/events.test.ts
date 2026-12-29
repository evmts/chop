import { FetchHttpClient } from "@effect/platform"
import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../../node/index.js"
import { rpcCall } from "../../rpc/client.js"
import { startRpcServer } from "../../rpc/server.js"
import { runCli } from "../test-helpers.js"
import { buildTopicFilter, decodeEventLog, parseEventSignature } from "./events.js"
import { sendHandler } from "./rpc.js"

const ALICE = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
const BOB = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
const CAROL = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"

const word = (hex: string) => `0x${hex.replace(/^0x/, "").padStart(64, "0")}`

// The topics and data below were emitted by contracts compiled with solc 0.8.39 and run on Anvil.
const TRANSFER = "event Transfer(address indexed from, address indexed to, uint256 value);"
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
const MEMO = "Memo(uint256 indexed id, string indexed tag, string text, uint256[] parts)"
const MEMO_TOPIC = "0xe0887e2e8fdc31f86a8125cc30489304d838fab210c46327d844b076a1229b12"
const OPS_TOPIC = "0x648c1041397070b6773cd376c40d6c1919cba81c9174b0a822ac0f4174eaf131"
const MEMO_DATA = `0x${[
	"40",
	"80",
	"b",
	"68656c6c6f20776f726c64000000000000000000000000000000000000000000",
	"3",
	"1",
	"2",
	"3",
]
	.map((w) => word(w).slice(2))
	.join("")}`

describe("parseEventSignature", () => {
	it.effect("hashes the canonical form regardless of names, indexed and aliases", () =>
		Effect.gen(function* () {
			for (const sig of [
				TRANSFER,
				"Transfer(address,address,uint256)",
				"Transfer(address indexed, address indexed, uint)",
				" event  Transfer( address  indexed  from , address to,uint value ) ;",
			]) {
				const event = yield* parseEventSignature(sig)
				expect(event.signature).toBe("Transfer(address,address,uint256)")
				expect(event.topic0).toBe(TRANSFER_TOPIC)
			}
			expect((yield* parseEventSignature(MEMO)).topic0).toBe(MEMO_TOPIC)
		}),
	)

	it.effect("canonicalizes nested tuples and arrays", () =>
		Effect.gen(function* () {
			const event = yield* parseEventSignature("Filled(tuple(uint a, (int, bytes4) b)[] indexed orders, int[2][] x)")
			expect(event.signature).toBe("Filled((uint256,(int256,bytes4))[],int256[2][])")
			expect(event.params.map((p) => [p.name, p.indexed])).toEqual([
				["orders", true],
				["x", false],
			])
		}),
	)

	it.effect("rejects signatures that could not match any event", () =>
		Effect.gen(function* () {
			for (const sig of [
				"Transfer(unit256)",
				"Transfer(uint7)",
				"Transfer(bytes33)",
				"Transfer(IERC20 token)",
				"Transfer(address,,uint256)",
				"Transfer(address from indexed)",
				"(address)",
				"Transfer(address)(uint256)",
				"Transfer(address",
				"E(bool indexed,bool indexed,bool indexed,bool indexed)",
			]) {
				const error = yield* parseEventSignature(sig).pipe(Effect.flip)
				expect(error._tag, sig).toBe("InvalidSignatureError")
			}
		}),
	)
})

describe("buildTopicFilter", () => {
	it.effect("assigns values to indexed parameters in order", () =>
		Effect.gen(function* () {
			expect((yield* buildTopicFilter(TRANSFER, [])).topics).toEqual([TRANSFER_TOPIC])
			expect((yield* buildTopicFilter(TRANSFER, ["", CAROL])).topics).toEqual([TRANSFER_TOPIC, null, word(CAROL)])
			// The unindexed first parameter does not consume a value.
			const { topics } = yield* buildTopicFilter("E(uint256 a, int8 indexed b, bool indexed c, bytes4 indexed d)", [
				"-1",
				"true",
				"0xa9059cbb",
			])
			expect(topics.slice(1)).toEqual([`0x${"f".repeat(64)}`, word("1"), `0xa9059cbb${"0".repeat(56)}`])
		}),
	)

	it.effect("hashes indexed strings and bytes without an ABI length prefix", () =>
		Effect.gen(function* () {
			expect((yield* buildTopicFilter(MEMO, ["", "ops"])).topics).toEqual([MEMO_TOPIC, null, OPS_TOPIC])
			expect((yield* buildTopicFilter("E(bytes indexed)", ["0x6f7073"])).topics[1]).toBe(OPS_TOPIC)
		}),
	)

	it.effect("passes raw topics through", () =>
		Effect.gen(function* () {
			const filter = yield* buildTopicFilter(TRANSFER_TOPIC, ["", word(CAROL)])
			expect(filter).toEqual({ topics: [TRANSFER_TOPIC, null, word(CAROL)] })
		}),
	)

	it.effect("rejects filter values for parameters that are not indexed", () =>
		Effect.gen(function* () {
			const unindexed = yield* buildTopicFilter("Transfer(address,address,uint256)", ["", CAROL]).pipe(Effect.flip)
			expect(unindexed.message).toContain("0 indexed parameter(s), got 2")
			const extra = yield* buildTopicFilter(TRANSFER, [ALICE, CAROL, "250"]).pipe(Effect.flip)
			expect(extra.message).toContain("2 indexed parameter(s), got 3")
		}),
	)

	it.effect("rejects values that would silently match nothing", () =>
		Effect.gen(function* () {
			for (const [sigOrTopic, value] of [
				["E(address indexed)", "0x1234"],
				["E(address indexed)", "alice.eth"],
				["E(bool indexed)", "yes"],
				["E(uint8 indexed)", "300"],
				["E(uint256 indexed)", " "],
				["E(bytes4 indexed)", "0xa9"],
				["E(bytes indexed)", "ops"],
				["E(uint256[] indexed)", "[1]"],
				["E((uint256,bool) indexed)", "(1,true)"],
				[TRANSFER_TOPIC, CAROL],
				["Transfer", ""],
			] as const) {
				const error = yield* buildTopicFilter(sigOrTopic, [value]).pipe(Effect.flip)
				expect(["EventFilterError", "HexDecodeError"], `${sigOrTopic} ${value}`).toContain(error._tag)
			}
			const five = yield* buildTopicFilter(TRANSFER_TOPIC, ["", "", "", ""]).pipe(Effect.flip)
			expect(five.message).toBe("A log has at most 4 topics")
		}),
	)
})

describe("decodeEventLog", () => {
	it.effect("combines topics and data in declaration order", () =>
		Effect.gen(function* () {
			const event = yield* parseEventSignature(MEMO)
			const params = yield* decodeEventLog(event, { topics: [MEMO_TOPIC, word("2a"), OPS_TOPIC], data: MEMO_DATA })
			expect(params).toEqual([
				{ name: "id", value: "42" },
				{ name: "tag", value: OPS_TOPIC },
				{ name: "text", value: '"hello world"' },
				{ name: "parts", value: "[1, 2, 3]" },
			])
		}),
	)

	it.effect("reads indexed values from topics when they follow unindexed ones", () =>
		Effect.gen(function* () {
			const event = yield* parseEventSignature("E(uint256, bool indexed, uint256[2] indexed, int8)")
			const params = yield* decodeEventLog(event, {
				topics: [event.topic0, word("1"), OPS_TOPIC],
				data: `${word("7")}${"f".repeat(64)}`,
			})
			expect(params.map((p) => `${p.name}=${p.value}`)).toEqual(["arg0=7", "arg1=true", `arg2=${OPS_TOPIC}`, "arg3=-1"])
		}),
	)

	it.effect("fails on another event or another set of indexed parameters", () =>
		Effect.gen(function* () {
			const event = yield* parseEventSignature(TRANSFER)
			for (const topics of [
				[TRANSFER_TOPIC, word(ALICE), word(CAROL), word("7")],
				[TRANSFER_TOPIC],
				[MEMO_TOPIC, word(ALICE), word(CAROL)],
				undefined,
			]) {
				const error = yield* decodeEventLog(event, { topics, data: "0x" }).pipe(Effect.flip)
				expect(error._tag).toBe("EventFilterError")
			}
		}),
	)

	it.effect("decodes an event whose parameters are all indexed", () =>
		Effect.gen(function* () {
			const event = yield* parseEventSignature("Transfer(address indexed, address indexed, uint256 indexed tokenId)")
			const params = yield* decodeEventLog(event, {
				topics: [TRANSFER_TOPIC, word(ALICE), word(CAROL), word("7")],
				data: "0x",
			})
			expect(params.map((p) => p.name)).toEqual(["arg0", "arg1", "tokenId"])
			expect(params.map((p) => p.value.toLowerCase())).toEqual([ALICE, CAROL, "7"])
		}),
	)

	// The ABI decoder has no tuple support yet
	it.effect("fails on tuples in the data instead of printing wrong values", () =>
		Effect.gen(function* () {
			const event = yield* parseEventSignature("Filled((uint256 amount, bool done) order)")
			const data = `${word("5")}${word("1").slice(2)}`
			const error = yield* decodeEventLog(event, { topics: [event.topic0], data }).pipe(Effect.flip)
			expect(error._tag).toBe("AbiError")
		}),
	)

	it.effect("escapes control characters in emitted strings", () =>
		Effect.gen(function* () {
			const event = yield* parseEventSignature("Note(string text)")
			const [param] = yield* decodeEventLog(event, {
				topics: [event.topic0],
				data: `${word("20")}${word("6").slice(2)}${"1b5b324a0a7f".padEnd(64, "0")}`,
			})
			expect(param?.value).toBe('"\\u001b[2J\\n\\u007f"')
			// U+202E reverses the text that follows it
			const [reversed] = yield* decodeEventLog(event, {
				topics: [event.topic0],
				data: `${word("20")}${word("4").slice(2)}${"e280ae61".padEnd(64, "0")}`,
			})
			expect(reversed?.value).toBe('"\\u202ea"')
		}),
	)
})

describe("chop logs with an event signature", () => {
	/** Runtime code that emits one log with the given topics and data when called. */
	const emitter = (topics: readonly string[], data: string) => {
		const byte = (n: number) => n.toString(16).padStart(2, "0")
		const payload = [...topics, data].map((h) => h.slice(2)).join("")
		// PUSH1 size, PUSH1 offset, PUSH1 0, CODECOPY, then PUSH1 slot, MLOAD for each topic, last topic first
		const loads = topics.map((_, i) => `60${byte(i * 32)}51`).reverse()
		const log = `60${byte(data.length / 2 - 1)}60${byte(topics.length * 32)}${byte(0xa0 + topics.length)}00`
		const start = 7 + loads.length * 3 + 6
		return `0x60${byte(payload.length / 2)}60${byte(start)}600039${loads.join("")}${log}${payload}`
	}

	const setup = Effect.gen(function* () {
		const node = yield* TevmNodeService
		const server = yield* startRpcServer({ port: 0 }, node)
		const url = `http://127.0.0.1:${server.port}`
		const emit = (id: number, topics: readonly string[], data: string) =>
			Effect.gen(function* () {
				const address = `0x${id.toString(16).padStart(40, "0")}`
				yield* rpcCall(url, "anvil_setCode", [address, emitter(topics, data)])
				yield* sendHandler(url, address, ALICE, undefined, [])
			})
		yield* emit(0x1001, [TRANSFER_TOPIC, word(ALICE), word(BOB)], word("64"))
		yield* emit(0x1002, [TRANSFER_TOPIC, word(ALICE), word(CAROL)], word("fa"))
		// An ERC-721 transfer to Carol: same topic 0, but the token ID is indexed.
		yield* emit(0x1003, [TRANSFER_TOPIC, word(ALICE), word(CAROL), word("7")], "0x")
		yield* emit(0x1004, [MEMO_TOPIC, word("2a"), OPS_TOPIC], word("0"))
		const logs = (args: string) => Effect.promise(() => runCli(`logs --from-block 1 ${args} -r ${url}`))
		return { server, logs }
	})

	it.effect("finds and decodes transfers to one recipient", () =>
		Effect.gen(function* () {
			const { server, logs } = yield* setup
			try {
				const text = yield* logs(`'${TRANSFER}' '' ${CAROL}`)
				expect(text.exitCode, text.stderr).toBe(0)
				expect(text.stdout).toContain(`  from: ${ALICE}\n  to: ${CAROL}\n  value: 250\n---`)
				expect(text.stdout).not.toContain(BOB.slice(2))
				expect(text.stdout).toContain("(not decoded: expected 2 indexed parameter(s), log has 3)")

				const json = JSON.parse((yield* logs(`'${TRANSFER}' '' ${CAROL} --json`)).stdout)
				expect(json.map((l: { address: string }) => Number(l.address))).toEqual([0x1002, 0x1003])
				expect(Object.keys(json[0])).not.toContain("decoded")

				const tagged = JSON.parse((yield* logs(`'${MEMO}' '' ops --json`)).stdout)
				expect(tagged).toHaveLength(1)
				expect((yield* logs(`'${MEMO}' '' dev`)).stdout).toContain("No logs found")
			} finally {
				yield* server.close()
			}
		}).pipe(Effect.provide(TevmNode.LocalTest()), Effect.provide(FetchHttpClient.layer)),
	)

	it.effect("keeps --topic working and refuses ambiguous or invalid filters", () =>
		Effect.gen(function* () {
			const { server, logs } = yield* setup
			try {
				const byTopic = yield* logs(`--topic ${TRANSFER_TOPIC} --json`)
				expect(JSON.parse(byTopic.stdout)).toHaveLength(3)

				const both = yield* logs(`--topic ${TRANSFER_TOPIC} '${TRANSFER}'`)
				expect(both.exitCode).not.toBe(0)
				expect(both.stderr).toContain("not both")

				const unindexed = yield* logs(`'Transfer(address,address,uint256)' '' ${CAROL}`)
				expect(unindexed.exitCode).not.toBe(0)
				expect(unindexed.stdout).not.toContain("Address:")
				expect(unindexed.stderr).toContain("0 indexed parameter(s), got 2")
			} finally {
				yield* server.close()
			}
		}).pipe(Effect.provide(TevmNode.LocalTest()), Effect.provide(FetchHttpClient.layer)),
	)
})
