import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

const CONTRACT = `0x${"c0".repeat(20)}`
const EMPTY = `0x${"e0".repeat(20)}`
const word = (value: number | bigint) => `0x${value.toString(16).padStart(64, "0")}`
/** Stores the first word of calldata in slot 0. Without calldata it returns slot 0. */
const REGISTER = "0x3615600c57600035600055005b60005460005260206000f3"
const returning = (code: string) => `0x${code}60005260206000f3`
const NUMBER = returning("43")

const setup = Effect.gen(function* () {
	const node = yield* TevmNodeService
	const rpc = (method: string, ...params: unknown[]) => methodRouter(node)(method, params)
	const rejection = (method: string, ...params: unknown[]) => Effect.flip(rpc(method, ...params))
	const from = node.accounts[0]?.address ?? ""
	const to = node.accounts[1]?.address ?? ""
	yield* rpc("anvil_setCode", CONTRACT, REGISTER)
	yield* rpc("evm_mine") // 1
	const write = (value: number) => rpc("eth_sendTransaction", { from, to: CONTRACT, data: word(value) })
	yield* write(11) // 2
	yield* write(22) // 3
	yield* rpc("eth_sendTransaction", { from, to, value: "0x5" }) // 4
	return { rpc, rejection, write, from, to, node }
})
const local = Effect.provide(TevmNode.LocalTest())
const start = 10_000n * 10n ** 18n
const hex = (value: bigint) => `0x${value.toString(16)}`

describe("requests for an earlier block", () => {
	it.effect("read the state after that block", () =>
		Effect.gen(function* () {
			const { rpc, from, to } = yield* setup
			for (const [block, value] of [
				["earliest", 0],
				["0x1", 0],
				["0x2", 11],
				["0x3", 22],
				["latest", 22],
			] as const) {
				expect(yield* rpc("eth_getStorageAt", CONTRACT, "0x0", block)).toBe(word(value))
				expect(yield* rpc("eth_call", { to: CONTRACT }, block)).toBe(word(value))
			}
			expect(yield* rpc("eth_getBalance", to, "0x3")).toBe(hex(start))
			expect(yield* rpc("eth_getBalance", to, "0x4")).toBe(hex(start + 5n))
			expect(yield* rpc("eth_getTransactionCount", from, "0x1")).toBe("0x0")
			expect(yield* rpc("eth_getTransactionCount", from, "0x3")).toBe("0x2")
			expect(yield* rpc("eth_getTransactionCount", from)).toBe("0x3")
		}).pipe(local),
	)

	it.effect("accept EIP-1898 objects", () =>
		Effect.gen(function* () {
			const { rpc, rejection } = yield* setup
			const { hash } = (yield* rpc("eth_getBlockByNumber", "0x2", false)) as { hash: string }
			for (const block of [{ blockNumber: "0x2" }, { blockHash: hash }, { blockHash: hash, requireCanonical: true }]) {
				expect(yield* rpc("eth_getStorageAt", CONTRACT, "0x0", block)).toBe(word(11))
			}
			for (const block of [{}, { blockNumber: "0x2", blockHash: hash }, [], 2]) {
				expect((yield* rejection("eth_getStorageAt", CONTRACT, "0x0", block))._tag).toBe("InvalidParamsError")
			}
		}).pipe(local),
	)

	it.effect("fail for a block that does not exist instead of reading the latest one", () =>
		Effect.gen(function* () {
			const { rejection, to } = yield* setup
			expect(yield* rejection("eth_getBalance", to, "0x99")).toMatchObject({
				_tag: "InvalidParamsError",
				message: "State at block 153 is not available. This node has blocks 0 to 4",
			})
			for (const block of ["newest", "", "5", { blockHash: word(999) }]) {
				for (const [method, ...params] of [
					["eth_getBalance", to],
					["eth_getCode", to],
					["eth_call", { to }],
				] as const) {
					expect((yield* rejection(method, ...params, block))._tag).toBe("InvalidParamsError")
				}
			}
		}).pipe(local),
	)

	it.effect("keep manual changes with the block they followed", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			yield* rpc("anvil_setBalance", EMPTY, "0x7")
			expect(yield* rpc("eth_getBalance", EMPTY, "0x4")).toBe("0x7")
			yield* rpc("anvil_mine", "0x2")
			yield* rpc("anvil_setBalance", EMPTY, "0x8")
			yield* rpc("evm_mine")
			for (const [block, balance] of [
				["0x3", "0x0"],
				["0x4", "0x7"],
				["0x5", "0x7"],
				["0x6", "0x8"],
				["0x7", "0x8"],
			]) {
				expect(yield* rpc("eth_getBalance", EMPTY, block)).toBe(balance)
			}
		}).pipe(local),
	)

	it.effect("leave out transactions of a later block that was mined manually", () =>
		Effect.gen(function* () {
			const { rpc, write } = yield* setup
			yield* rpc("evm_setAutomine", false)
			yield* write(33)
			yield* write(44)
			yield* rpc("evm_mine") // 5
			yield* rpc("evm_mine") // 6
			for (const [block, value] of [
				["0x4", 22],
				["0x5", 44],
				["0x6", 44],
			] as const) {
				expect(yield* rpc("eth_getStorageAt", CONTRACT, "0x0", block)).toBe(word(value))
			}
		}).pipe(local),
	)

	it.effect("follow a snapshot revert, an import and a reset", () =>
		Effect.gen(function* () {
			const { rpc, rejection, write } = yield* setup
			const snapshot = yield* rpc("evm_snapshot")
			yield* write(33) // 5
			yield* rpc("evm_revert", snapshot)
			yield* write(44) // 5 again
			yield* rpc("anvil_loadState", {
				[CONTRACT]: { nonce: "0x0", balance: "0x1", code: REGISTER, storage: { [word(0)]: "0x37" } },
			})
			yield* rpc("evm_mine") // 6
			yield* write(66) // 7
			for (const [block, value] of [
				["0x2", 11],
				["0x4", 22],
				["0x5", 0x37],
				["0x6", 0x37],
				["0x7", 66],
			] as const) {
				expect(yield* rpc("eth_getStorageAt", CONTRACT, "0x0", block)).toBe(word(value))
			}
			yield* rpc("anvil_reset")
			expect(yield* rpc("eth_getStorageAt", CONTRACT, "0x0", "0x0")).toBe(word(0))
			expect((yield* rejection("eth_getStorageAt", CONTRACT, "0x0", "0x2"))._tag).toBe("InvalidParamsError")
		}).pipe(local),
	)

	it.effect("give the code the header of that block", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			yield* rpc("anvil_setCode", EMPTY, NUMBER)
			yield* rpc("evm_mine") // 5
			expect(yield* rpc("eth_call", { to: EMPTY }, "0x4")).toBe(word(4))
			expect(yield* rpc("eth_call", { to: EMPTY }, "latest")).toBe(word(5))
			expect(yield* rpc("eth_call", { to: EMPTY }, "pending")).toBe(word(6))
			const trace = (yield* rpc("debug_traceCall", { to: EMPTY }, "0x4")) as { returnValue: string }
			expect(trace.returnValue).toBe(word(4))
		}).pipe(local),
	)
})

describe("simulation overrides", () => {
	it.effect("replace account values for one request", () =>
		Effect.gen(function* () {
			const { rpc, from } = yield* setup
			const call = (account: object, address = CONTRACT) =>
				rpc("eth_call", { from, to: address }, "latest", { [address]: account })
			const SECOND = returning("600154")
			expect(yield* call({ stateDiff: { "0x0": "0x4d" } })).toBe(word(77))
			expect(yield* call({ state: { "0x1": "0x4d" } })).toBe(word(0))
			expect(yield* call({ code: SECOND, state: { [word(1)]: word(77) } })).toBe(word(77))
			expect(yield* call({ code: SECOND, stateDiff: {} })).toBe(word(0))
			expect(yield* call({ code: returning("47"), balance: "0x7b" }, EMPTY)).toBe(word(123))
			// Addresses match in any letter case, and an override applies to an earlier block too.
			expect(
				yield* rpc("eth_call", { to: EMPTY }, "0x2", { [EMPTY.toUpperCase().replace("0X", "0x")]: { code: NUMBER } }),
			).toBe(word(2))
			expect(yield* rpc("eth_getCode", EMPTY, "latest")).toBe("0x")
			expect(yield* rpc("eth_call", { to: CONTRACT }, "latest")).toBe(word(22))
		}).pipe(local),
	)

	it.effect("fund a caller, and apply to estimates, access lists and traces", () =>
		Effect.gen(function* () {
			const { rpc, rejection } = yield* setup
			const poor = `0x${"d0".repeat(20)}`
			const tx = { from: poor, to: EMPTY, value: "0x5" }
			expect((yield* rejection("eth_call", tx, "latest"))._tag).toBe("InternalError")
			expect(yield* rpc("eth_call", tx, "latest", { [poor]: { balance: "0x5" } })).toBe("0x")
			const reader = { [EMPTY]: { code: returning("600154") } }
			const plain = BigInt((yield* rpc("eth_estimateGas", { to: EMPTY })) as string)
			expect(BigInt((yield* rpc("eth_estimateGas", { to: EMPTY }, "latest", reader)) as string)).toBeGreaterThan(plain)
			expect(yield* rpc("eth_createAccessList", { to: EMPTY }, "latest", reader)).toMatchObject({
				accessList: [{ address: EMPTY, storageKeys: [word(1)] }],
			})
			const trace = (yield* rpc("debug_traceCall", { to: EMPTY }, "latest", {
				stateOverrides: reader,
				blockOverrides: {},
			})) as { structLogs: unknown[] }
			expect(trace.structLogs.length).toBeGreaterThan(5)
		}).pipe(local),
	)

	it.effect("replace header values", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			const address = `0x${"ab".repeat(20)}`
			const cases = [
				["43", { number: "0x3e7" }, word(999)],
				["42", { time: "0x3e7" }, word(999)],
				["45", { gasLimit: "0x3e7" }, word(999)],
				["41", { feeRecipient: address }, word(BigInt(address))],
				["41", { coinbase: address }, word(BigInt(address))],
				["44", { prevRandao: word(999) }, word(999)],
				["44", { random: word(999) }, word(999)],
				["48", { baseFeePerGas: "0x3e7" }, word(999)],
				["48", { baseFee: "0x3e7" }, word(999)],
				["4a", { blobBaseFee: "0x3e7" }, word(999)],
			] as const
			for (const [opcode, header, expected] of cases) {
				const state = { [EMPTY]: { code: returning(opcode) } }
				expect(yield* rpc("eth_call", { to: EMPTY }, "latest", state, header)).toBe(expected)
			}
		}).pipe(local),
	)

	it.effect("reject what the node cannot apply", () =>
		Effect.gen(function* () {
			const { rejection } = yield* setup
			const states = [
				[],
				{ "0x12": {} },
				{ [EMPTY]: 5 },
				{ [EMPTY]: { movePrecompileToAddress: EMPTY } },
				{ [EMPTY]: { balance: 5 } },
				{ [EMPTY]: { code: "0x123" } },
				{ [EMPTY]: { state: {}, stateDiff: {} } },
				{ [EMPTY]: { stateDiff: { slot: "0x1" } } },
			]
			for (const state of states) {
				expect((yield* rejection("eth_call", { to: EMPTY }, "latest", state))._tag).toBe("InvalidParamsError")
			}
			for (const header of [
				"0x1",
				{ withdrawals: [] },
				{ number: "ten" },
				{ feeRecipient: "0x12" },
				{ toString: "0x1" },
			]) {
				expect((yield* rejection("eth_call", { to: EMPTY }, "latest", {}, header))._tag).toBe("InvalidParamsError")
			}
		}).pipe(local),
	)
})
