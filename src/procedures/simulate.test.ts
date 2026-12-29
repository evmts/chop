import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { authorization } from "micro-eth-signer"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

type Json = Record<string, unknown>
type Log = { address: string; topics: string[]; data: string; logIndex: string; blockHash: string }
type Call = { returnData: string; logs: Log[]; gasUsed: string; status: string; error?: Json }
type Block = Json & { calls: Call[]; transactions: Json[] }

const hex = (value: bigint | number) => `0x${value.toString(16)}`
const word = (value: bigint | number) => `0x${value.toString(16).padStart(64, "0")}`
const address = (byte: string) => `0x${byte.repeat(20)}`
const REGISTER = address("c0")
const OTHER = address("0e")
const NOBODY = address("ab")
const ETHER = address("ee")
/** Stores the first word of calldata in slot 0 and logs it as a topic. Without calldata it returns slot 0. */
const REGISTER_CODE = "0x36600c575f545f5260205ff35b5f35805f555f5fa100"
/** Returns the word that an opcode pushes. */
const returning = (code: string) => `0x${code}5f5260205ff3`
/** CALL with half of the value received, then LOG0. */
const forwarding = (to: string, end: string) => `5f5f5f5f6002340473${to.slice(2)}5af1505f5fa0${end}`

const setup = Effect.gen(function* () {
	const node = yield* TevmNodeService
	const rpc = (method: string, ...params: unknown[]) => methodRouter(node)(method, params)
	const [from, to] = node.accounts.map((account) => account.address) as [string, string]
	yield* rpc("anvil_setCode", REGISTER, REGISTER_CODE)
	yield* rpc("eth_sendTransaction", { from, to, value: "0x1" }) // block 1
	const simulate = (blocks: Json[], options: Json = {}, ...block: unknown[]) =>
		Effect.map(
			rpc("eth_simulateV1", { blockStateCalls: blocks, ...options }, ...block),
			(result) => result as unknown as Block[],
		)
	const rejection = (blocks: unknown, options: Json = {}) =>
		Effect.flip(rpc("eth_simulateV1", { blockStateCalls: blocks, ...options }))
	return { rpc, simulate, rejection, from, to }
})
const on = <A, E>(test: Effect.Effect<A, E, TevmNodeService>) => test.pipe(Effect.provide(TevmNode.LocalTest()))
const outputs = (blocks: Block[]) => blocks.map(({ calls }) => calls.map(({ returnData }) => returnData))

describe("eth_simulateV1", () => {
	it.effect("gives transactions the results they get when they are sent", () =>
		on(
			Effect.gen(function* () {
				const { rpc, simulate, from, to } = yield* setup
				const signer = word(77)
				const { chainId, r, s, yParity, ...rest } = authorization.sign(
					{ chainId: 31337n, address: REGISTER, nonce: 0n },
					signer,
					false,
				)
				const signed = {
					...{ address: rest.address, nonce: "0x0", chainId: hex(chainId), yParity: hex(yParity ?? 0) },
					...{ r: hex(r), s: hex(s) },
				}
				const fees = { maxFeePerGas: "0x77359400", maxPriorityFeePerGas: "0x1", gas: "0x493e0" }
				const calls = [
					{ from, to: REGISTER, data: word(5) },
					{ from, to: REGISTER, data: word(0) }, // earns a refund
					{ from, to, value: "0x7" },
					{ from, data: "0x60015f5360015ff3" }, // deploys the code 0x01
					{ from, data: returning("30") },
					{ from, to: REGISTER, authorizationList: [signed] },
					{ from, to: REGISTER, data: word(9), accessList: [{ address: REGISTER, storageKeys: [word(0)] }] },
				].map((call) => ({ ...call, ...fees }))
				const blocks = yield* simulate(
					calls.map((call) => ({ calls: [call], blockOverrides: { baseFeePerGas: "0x3b9aca00" } })),
					{ validation: true },
				)
				for (const [index, call] of calls.entries()) {
					yield* rpc("anvil_setNextBlockBaseFeePerGas", "0x3b9aca00")
					const hash = yield* rpc("eth_sendTransaction", call)
					const receipt = (yield* rpc("eth_getTransactionReceipt", hash)) as Json & { logs: Log[] }
					const result = blocks[index]?.calls[0]
					expect(result).toMatchObject({ gasUsed: receipt.gasUsed, status: receipt.status, logs: receipt.logs })
					// The development account signs both, so even the hash is the same.
					expect(blocks[index]).toMatchObject({ transactions: [hash], number: receipt.blockNumber })
				}
				const balance = yield* rpc("eth_getBalance", from)
				const [last] = yield* simulate([
					{ calls: [{ to: OTHER }], stateOverrides: { [OTHER]: { code: returning(`73${from.slice(2)}31`) } } },
				])
				expect(BigInt(last?.calls[0]?.returnData ?? 0)).toBe(BigInt(balance as string))
			}),
		),
	)

	it.effect("carries state from call to call and block to block, and keeps none of it", () =>
		on(
			Effect.gen(function* () {
				const { rpc, simulate, from } = yield* setup
				const before = yield* rpc("eth_getBalance", from)
				const blocks = yield* simulate([
					{ calls: [{ to: REGISTER }, { from, to: REGISTER, data: word(5), gasPrice: "0x1" }, { to: REGISTER }] },
					{ calls: [{ to: REGISTER }] },
				])
				expect(outputs(blocks)).toEqual([[word(0), "0x", word(5)], [word(5)]])
				expect(yield* rpc("eth_getStorageAt", REGISTER, "0x0", "latest")).toBe(word(0))
				expect(yield* rpc("eth_getBalance", from)).toBe(before)
				expect(yield* rpc("eth_getTransactionCount", from)).toBe("0x1")
				expect(yield* rpc("eth_blockNumber")).toBe("0x1")
			}),
		),
	)

	it.effect("applies overrides before the block that names them", () =>
		on(
			Effect.gen(function* () {
				const { rpc, simulate, from } = yield* setup
				yield* rpc("anvil_setStorageAt", REGISTER, "0x0", word(3))
				const slot = (value: number) => ({ [word(0)]: word(value) })
				const read = { calls: [{ to: REGISTER }] }
				const blocks = yield* simulate([
					read,
					{ ...read, stateOverrides: { [REGISTER]: { stateDiff: slot(4) } } },
					read,
					{ ...read, stateOverrides: { [REGISTER]: { state: { [word(1)]: word(1) } } } },
					{ calls: [{ from: NOBODY, to: OTHER, value: "0x5" }], stateOverrides: { [NOBODY]: { balance: "0x5" } } },
					{ calls: [{ to: OTHER }], stateOverrides: { [OTHER]: { code: returning("47") } } },
				])
				expect(outputs(blocks)).toEqual([[word(3)], [word(4)], [word(4)], [word(0)], ["0x"], [word(5)]])
				// The state of an earlier block, where the slot was still empty.
				yield* rpc("eth_sendTransaction", { from, to: REGISTER, data: word(8) })
				yield* rpc("eth_sendTransaction", { from, to: REGISTER, data: word(9) })
				expect(outputs(yield* simulate([read], {}, "0x2"))).toEqual([[word(8)]])
			}),
		),
	)

	it.effect("numbers and dates blocks, fills the gaps, and lets code see them", () =>
		on(
			Effect.gen(function* () {
				const { rpc, simulate } = yield* setup
				const base = (yield* rpc("eth_getBlockByNumber", "latest", false)) as { timestamp: string; hash: string }
				const time = Number(base.timestamp)
				const read = (code: string) => ({ [OTHER]: { code: returning(code) } })
				const calls = [{ to: OTHER }]
				const miner = address("aa")
				const blocks = yield* simulate([
					{ calls, stateOverrides: read("43") },
					{
						calls,
						stateOverrides: read("41"),
						blockOverrides: { number: "0x5", feeRecipient: miner, gasLimit: "0x100000" },
					},
					{ calls, stateOverrides: read("42"), blockOverrides: { time: hex(time + 1000) } },
					{ calls, stateOverrides: read("600540") },
					{ calls, stateOverrides: read("600140") },
				])
				expect(blocks.map(({ number }) => Number(number))).toEqual([2, 3, 4, 5, 6, 7, 8])
				expect(blocks.map(({ timestamp }) => Number(timestamp) - time)).toEqual([12, 24, 36, 48, 1000, 1012, 1024])
				expect(blocks.map(({ parentHash }) => parentHash)).toEqual([
					base.hash,
					...blocks.slice(0, -1).map(({ hash }) => hash),
				])
				expect(outputs(blocks)).toEqual([
					[word(2)],
					[],
					[],
					[word(BigInt(miner))],
					[word(time + 1000)],
					[blocks[3]?.hash],
					[base.hash],
				])
				// Later blocks inherit the producer and the gas limit.
				expect(blocks[6]).toMatchObject({ miner, gasLimit: "0x100000", baseFeePerGas: "0x0" })
			}),
		),
	)

	it.effect("reports a failed call and goes on", () =>
		on(
			Effect.gen(function* () {
				const { simulate, from } = yield* setup
				const reason = `08c379a0${word(32).slice(2)}${word(4).slice(2)}${Buffer.from("nope").toString("hex").padEnd(64, "0")}`
				const stateOverrides = {
					[OTHER]: { code: `0x6064600a5f3960645ffd${reason}` },
					[NOBODY]: { code: "0x5f56" },
				}
				const calls = [{ to: OTHER }, { from, to: NOBODY, value: "0x5", gas: "0x7530" }, { from, to: REGISTER }]
				const [block] = yield* simulate([{ stateOverrides, calls }])
				expect(block?.calls).toMatchObject([
					{ status: "0x0", error: { code: 3, message: "execution reverted: nope", data: `0x${reason}` } },
					{ status: "0x0", returnData: "0x", gasUsed: "0x7530", error: { code: -32015, message: expect.any(String) } },
					{ status: "0x1" },
				])
				expect(block?.calls[2]).not.toHaveProperty("error")
				const used = block?.calls.reduce((sum, { gasUsed }) => sum + Number(gasUsed), 0)
				expect(Number(block?.gasUsed)).toBe(used)
			}),
		),
	)

	it.effect("lists transfers among the logs, without those that were undone", () =>
		on(
			Effect.gen(function* () {
				const { simulate, from } = yield* setup
				const [middle, undone] = [address("d1"), address("d2")]
				const stateOverrides = {
					[middle]: { code: `0x5f5fa0${forwarding(undone, "")}${forwarding(OTHER, "00")}` },
					[undone]: { code: `0x${forwarding(OTHER, "5f5ffd")}` },
				}
				const blocks = [
					{
						stateOverrides,
						calls: [
							{ from, to: middle, value: "0x64" },
							{ from, to: OTHER },
						],
					},
				]
				const [traced] = yield* simulate(blocks, { traceTransfers: true })
				const logs = traced?.calls[0]?.logs ?? []
				const move = (source: string, target: string, value: number) => ({
					address: ETHER,
					topics: [expect.stringMatching(/^0xddf252ad/), word(BigInt(source)), word(BigInt(target))],
					data: word(value),
				})
				const log = { address: middle, topics: [], data: "0x" }
				expect(logs).toMatchObject([move(from, middle, 100), log, log, move(middle, OTHER, 50), log])
				expect(logs.map(({ logIndex }) => Number(logIndex))).toEqual([0, 1, 2, 3, 4])
				expect(logs.every(({ blockHash }) => blockHash === traced?.hash)).toBe(true)
				expect(traced?.calls[1]?.logs).toEqual([])
				const [plain] = yield* simulate(blocks)
				expect(plain?.calls[0]?.logs).toMatchObject([log, log, log])
				expect(plain?.calls[0]?.gasUsed).toBe(traced?.calls[0]?.gasUsed)
			}),
		),
	)

	it.effect("returns whole transactions on request", () =>
		on(
			Effect.gen(function* () {
				const { simulate, from, to } = yield* setup
				const calls = [{ from, to, value: "0x1" }, { data: "0x00" }]
				const [block] = yield* simulate([{ calls }], { returnFullTransactions: true })
				expect(block?.transactions).toMatchObject([
					{ from: from.toLowerCase(), to: to.toLowerCase(), value: "0x1", nonce: "0x1", type: "0x2" },
					{ from: address("00"), to: null, input: "0x00", nonce: "0x0", transactionIndex: "0x1" },
				])
				expect(block?.transactions[0]).toMatchObject({ blockHash: block?.hash, blockNumber: "0x2", gasPrice: "0x0" })
			}),
		),
	)

	it.effect("rejects what a chain would not accept, with the code for it", () =>
		on(
			Effect.gen(function* () {
				const { rejection, from, to } = yield* setup
				const tx = { from, to, maxFeePerGas: "0x77359400" }
				const validation = { validation: true }
				for (const [code, blocks, options] of [
					[-38010, [{ calls: [{ ...tx, nonce: "0x0" }] }], validation],
					[-38011, [{ calls: [{ ...tx, nonce: "0x2" }] }], validation],
					[-38012, [{ calls: [{ from, to }] }], validation],
					[-38012, [{ calls: [{ ...tx, maxFeePerGas: "0x1" }], blockOverrides: { baseFeePerGas: "0x2" } }]],
					[-32602, [{ calls: [{ ...tx, maxPriorityFeePerGas: "0x77359401" }] }]],
					[-38013, [{ calls: [{ from, to, gas: "0x5207" }] }]],
					[-38014, [{ calls: [{ from: NOBODY, to, value: "0x1" }] }]],
					[-38015, [{ calls: [{ from, to, gas: "0x1c9c381" }] }]],
					[-38020, [{ blockOverrides: { number: "0x1" } }]],
					[-38021, [{ blockOverrides: { time: "0x1" } }]],
					[-38026, [{ blockOverrides: { number: "0x102" } }]],
				] as [number, Json[], Json?][]) {
					expect(yield* rejection(blocks, options)).toMatchObject({ _tag: "SimulationError", code })
				}
				for (const [blocks, options] of [
					[undefined],
					[{}],
					[[{ calls: {} }]],
					[[{ calls: [null], stateOverrides: 1 }]],
					[[{ blockOverrides: { withdrawals: [] } }]],
					[[{ calls: [{ to: "0x12" }] }]],
					[[{}], { validation: "yes" }],
				] as [unknown, Json?][]) {
					expect(yield* rejection(blocks, options)).toMatchObject({ _tag: "InvalidParamsError" })
				}
				expect(yield* rejection([])).toMatchObject({ code: -32602 })
			}),
		),
	)

	it.effect("limits the gas of all blocks together", () =>
		on(
			Effect.gen(function* () {
				const { simulate, rejection } = yield* setup
				// PUSH0, PUSH4 0x01000000, MSTORE. Memory expansion alone costs
				// more than either block allows, so each call runs out of gas immediately.
				const stateOverrides = { [OTHER]: { code: "0x5f630100000052" } }
				const block = { calls: [{ to: OTHER }] }
				const [first, second] = yield* simulate([{ ...block, stateOverrides }, block])
				expect([first?.calls[0]?.status, second?.calls[0]?.status]).toEqual(["0x0", "0x0"])
				expect([Number(first?.gasUsed), Number(second?.gasUsed)]).toEqual([30_000_000, 20_000_000])
				expect(yield* rejection([{ ...block, stateOverrides }, block, block])).toMatchObject({ code: -38026 })
			}),
		),
	)
})
