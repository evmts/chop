import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

type Json = Record<string, unknown>
type Frame = Json & { readonly calls: Frame[]; readonly logs: Json[] }

const TARGET = `0x${"c0".repeat(20)}`
const OTHER = `0x${"0e".repeat(20)}`
const FROM = `0x${"ab".repeat(20)}`
const slot = (value: number) => `0x${value.toString(16).padStart(64, "0")}`
/** CALL to an address with a value and no data, forwarding up to 65,535 gas. */
const callTo = (address: string, value: string) => `5f5f5f5f${value}73${address.slice(2)}61fffff150`
const RICH = `6f${"ff".repeat(16)}`

const setup = Effect.gen(function* () {
	const node = yield* TevmNodeService
	const router = methodRouter(node)
	const [sender] = (yield* router("eth_accounts", [])) as string[]
	return {
		router,
		sender,
		code: (code: string, address = TARGET) => router("anvil_setCode", [address, `0x${code}`]),
		trace: (options: Json, call: Json = {}) =>
			Effect.map(
				router("debug_traceCall", [{ from: FROM, to: TARGET, ...call }, "latest", options]),
				(result) => result as Frame,
			),
	}
})
const calls = (tracerConfig: Json = {}) => ({ tracer: "callTracer", tracerConfig })
const prestate = (tracerConfig: Json = {}) => ({ tracer: "prestateTracer", tracerConfig })

const on = <A, E>(test: Effect.Effect<A, E, TevmNodeService>) => test.pipe(Effect.provide(TevmNode.LocalTest()))

describe("callTracer", () => {
	it.effect("reports a transfer that the caller cannot fund, and goes on", () =>
		on(
			Effect.gen(function* () {
				const { code, trace } = yield* setup
				yield* code(`${callTo(OTHER, RICH)}${callTo(OTHER, "5f")}00`)
				const { calls: frames, ...top } = yield* trace(calls())
				expect(top).not.toHaveProperty("error")
				expect(frames).toMatchObject([
					{ type: "CALL", from: TARGET, to: OTHER, gasUsed: "0x0", error: "insufficient balance for transfer" },
					{ type: "CALL", from: TARGET, to: OTHER, gas: "0xffff", value: "0x0" },
				])
				// The attempt includes the stipend that a transfer adds.
				expect(frames[0]?.gas).toBe(`0x${(0xffff + 2300).toString(16)}`)
			}),
		),
	)

	it.effect("reports a refused creation at the end of the code", () =>
		on(
			Effect.gen(function* () {
				const { code, trace } = yield* setup
				yield* code(`60205f${RICH}f0`)
				const { calls: frames } = yield* trace(calls())
				expect(frames).toMatchObject([
					{ type: "CREATE", from: TARGET, input: slot(0), error: "insufficient balance for transfer" },
				])
				expect(frames[0]).not.toHaveProperty("to")
			}),
		),
	)

	it.effect("names the opcode that does not exist", () =>
		on(
			Effect.gen(function* () {
				const { code, trace } = yield* setup
				yield* code("5f0c")
				expect(yield* trace(calls())).toMatchObject({ error: "invalid opcode: opcode 0xc not defined" })
				yield* code("fe")
				expect(yield* trace(calls())).toMatchObject({ error: "invalid opcode: INVALID" })
				yield* code("5f56")
				expect(yield* trace(calls())).toMatchObject({ error: "invalid jump destination" })
			}),
		),
	)

	it.effect("decodes the reason of a revert", () =>
		on(
			Effect.gen(function* () {
				const { code, trace } = yield* setup
				/** Return the calldata as revert data. */
				yield* code("365f5f37365ffd")
				const word = (value: number) => value.toString(16).padStart(64, "0")
				const text = `08c379a0${word(32)}${word(4)}${Buffer.from("nope").toString("hex").padEnd(64, "0")}`
				const reason = (data: string) =>
					Effect.map(trace(calls(), { data: `0x${data}` }), (frame) => frame.revertReason)
				expect(yield* trace(calls(), { data: `0x${text}` })).toMatchObject({
					error: "execution reverted",
					output: `0x${text}`,
					revertReason: "nope",
				})
				expect(yield* reason(`4e487b71${word(0x11)}`)).toBe("arithmetic underflow or overflow")
				expect(yield* reason(`4e487b71${word(0x99)}`)).toBe("unknown panic code: 0x99")
				// Custom errors and damaged reasons have no text.
				for (const data of [
					"",
					"12345678",
					"08c379a0",
					`08c379a0${word(32)}${word(99)}`,
					`08c379a0${word(64)}${word(0)}`,
				]) {
					expect(yield* reason(data)).toBeUndefined()
				}
			}),
		),
	)

	it.effect("reports SELFDESTRUCT as a frame unless it fails", () =>
		on(
			Effect.gen(function* () {
				const { router, code, trace } = yield* setup
				// With calldata it destroys itself. Without, it calls itself statically with one byte.
				yield* code("36600d575f5f60015f305afa005b5fff")
				yield* router("anvil_setBalance", [TARGET, "0x5"])
				const destroyed = yield* trace(calls(), { data: "0x01" })
				expect(destroyed.calls).toMatchObject([
					{ type: "SELFDESTRUCT", from: TARGET, value: "0x5", gas: "0x0", input: "0x" },
				])
				const refused = yield* trace(calls())
				expect(refused.calls).toMatchObject([{ type: "STATICCALL", error: "write protection" }])
				expect(refused.calls[0]).not.toHaveProperty("calls")
				expect(refused.calls[0]).not.toHaveProperty("value")
			}),
		),
	)

	it.effect("numbers logs in the order of emission and drops those of a failed call", () =>
		on(
			Effect.gen(function* () {
				const { router, sender, code } = yield* setup
				yield* code("5f5fa05f5ffd", OTHER)
				const inner = `0x${"1e".repeat(20)}`
				yield* code("5f5fa000", inner)
				yield* code(`5f5fa0${callTo(OTHER, "5f")}${callTo(inner, "5f")}5f5fa000`)
				yield* router("evm_setAutomine", [false])
				yield* router("anvil_setCode", [inner, "0x5f5fa000"])
				const first = yield* router("eth_sendTransaction", [{ from: sender, to: inner, gas: "0x186a0" }])
				const second = yield* router("eth_sendTransaction", [{ from: sender, to: TARGET, gas: "0x186a0" }])
				yield* router("evm_mine", [])
				const receipt = (yield* router("eth_getTransactionReceipt", [second])) as { logs: { logIndex: string }[] }
				expect(receipt.logs.map((log) => log.logIndex)).toEqual(["0x1", "0x2", "0x3"])

				const withLog = calls({ withLog: true })
				const traced = (yield* router("debug_traceTransaction", [second, withLog])) as Frame
				expect(traced.logs).toMatchObject([
					{ address: TARGET, index: "0x1", position: "0x0" },
					{ address: TARGET, index: "0x3", position: "0x2" },
				])
				expect(traced.calls[0]).not.toHaveProperty("logs")
				expect(traced.calls[1]?.logs).toMatchObject([{ address: inner, index: "0x2", position: "0x0" }])

				const block = (yield* router("debug_traceBlockByNumber", ["0x1", withLog])) as {
					txHash: string
					result: Frame
				}[]
				expect(block.map(({ txHash }) => txHash)).toEqual([first, second])
				expect(block[1]?.result).toEqual(traced)
				const { hash } = (yield* router("eth_getBlockByNumber", ["0x1", false])) as { hash: string }
				expect(yield* router("debug_traceBlockByHash", [hash, withLog])).toEqual(block)
				expect(yield* router("debug_traceBlockByNumber", ["latest", withLog])).toEqual(block)
				const missing = yield* Effect.flip(router("debug_traceBlockByNumber", ["0x63", withLog]))
				expect(missing.message).toContain("Block 0x63 not found")

				const top = (yield* router("debug_traceTransaction", [
					second,
					calls({ onlyTopCall: true, withLog: true }),
				])) as Frame
				expect(top).not.toHaveProperty("calls")
				expect(top.logs).toHaveLength(2)
				expect(yield* router("debug_traceTransaction", [second, calls()])).not.toHaveProperty("logs")
			}),
		),
	)

	it.effect("stops before many calls with the same large input fill the memory", () =>
		on(
			Effect.gen(function* () {
				const { code, trace } = yield* setup
				// Loops over a call that passes one MiB. Sending more than the balance refuses it.
				for (const value of ["5f", RICH]) {
					yield* code(`5b5f5f620fffff5f${value}73${OTHER.slice(2)}5af1505f56`)
					const failed = yield* Effect.flip(trace(calls(), { gas: "0x2faf080" }))
					expect(failed.message).toContain("64 MiB")
				}
			}),
		),
	)

	it.effect("creates a contract when the call names no recipient, and pays intrinsic gas", () =>
		on(
			Effect.gen(function* () {
				const { router, trace } = yield* setup
				// Deploys one zero byte.
				const data = "0x60015ff3"
				const created = yield* trace(calls(), { to: undefined, data, gas: "0x186a0" })
				expect(created).toMatchObject({ type: "CREATE", from: FROM, input: data, output: "0x00", gas: "0x186a0" })
				expect(created.to).toMatch(/^0x[0-9a-f]{40}$/)
				expect(created.gasUsed).toBe(yield* router("eth_estimateGas", [{ from: FROM, data }]))
				// A failed creation has no address.
				expect(yield* trace(calls(), { to: undefined, data: "0xfe" })).not.toHaveProperty("to")
				const short = yield* Effect.flip(trace(calls(), { gas: "0x5207" }))
				expect(short.message).toContain("intrinsic gas too low")
				// The limit for simulations also applies here.
				expect(yield* trace(calls(), { gas: "0xffffffff" })).toMatchObject({ gas: "0x2faf080", gasUsed: "0x5208" })
			}),
		),
	)
})

describe("prestateTracer", () => {
	// Copies slot 1 to slot 0 and clears slot 1.
	const MOVE = "6001545f555f60015500"

	it.effect("lists what the execution read, as it was before", () =>
		on(
			Effect.gen(function* () {
				const { router, code, trace } = yield* setup
				yield* code(MOVE)
				yield* router("anvil_setStorageAt", [TARGET, "0x1", slot(7)])
				const before = {
					[TARGET]: { balance: "0x0", code: `0x${MOVE}`, storage: { [slot(0)]: slot(0), [slot(1)]: slot(7) } },
				}
				expect(yield* trace(prestate())).toEqual(before)
				expect(yield* trace(prestate({ includeEmpty: true }))).toEqual({ ...before, [FROM]: { balance: "0x0" } })
				expect(yield* trace(prestate({ disableCode: true, disableStorage: true }))).toEqual({
					[TARGET]: { balance: "0x0" },
				})
			}),
		),
	)

	it.effect("lists only what changed, with the fee of a transaction", () =>
		on(
			Effect.gen(function* () {
				const { router, sender, code } = yield* setup
				yield* code(MOVE)
				yield* router("anvil_setStorageAt", [TARGET, "0x1", slot(7)])
				const balance = () => router("eth_getBalance", [sender, "latest"])
				const before = yield* balance()
				const hash = yield* router("eth_sendTransaction", [{ from: sender, to: TARGET, gas: "0x186a0" }])
				expect(yield* router("debug_traceTransaction", [hash, prestate({ diffMode: true })])).toEqual({
					pre: {
						[String(sender)]: { balance: before },
						[TARGET]: { balance: "0x0", code: `0x${MOVE}`, storage: { [slot(1)]: slot(7) } },
					},
					post: {
						[String(sender)]: { balance: yield* balance(), nonce: 1 },
						[TARGET]: { storage: { [slot(0)]: slot(7) } },
					},
				})
			}),
		),
	)

	it.effect("charges a failed transaction and reports nothing else", () =>
		on(
			Effect.gen(function* () {
				const { router, sender, code } = yield* setup
				yield* code("60015f55fe")
				const hash = yield* router("eth_sendTransaction", [{ from: sender, to: TARGET, gas: "0x186a0", value: "0x5" }])
				const { pre, post } = (yield* router("debug_traceTransaction", [hash, prestate({ diffMode: true })])) as Record<
					string,
					Json
				>
				expect(Object.keys(pre ?? {})).toEqual([sender])
				expect(post).toEqual({
					[String(sender)]: { balance: yield* router("eth_getBalance", [sender, "latest"]), nonce: 1 },
				})
			}),
		),
	)

	it.effect("reports a created contract only in post, and not at all once it is gone", () =>
		on(
			Effect.gen(function* () {
				const { trace } = yield* setup
				const created = (yield* trace(prestate({ diffMode: true }), {
					to: undefined,
					data: "0x60015f5560015ff3",
				})) as unknown as Record<string, Json>
				expect(created.pre).toEqual({})
				expect(created.post).toMatchObject({ [FROM]: { nonce: 1 } })
				expect(Object.values(created.post ?? {})).toContainEqual({
					nonce: 1,
					code: "0x00",
					storage: { [slot(0)]: slot(1) },
				})
				const gone = yield* trace(prestate({ diffMode: true }), { to: undefined, data: "0x5fff" })
				expect(gone).toEqual({ pre: {}, post: { [FROM]: { nonce: 1 } } })
			}),
		),
	)
})

describe("tracer options", () => {
	it.effect("rejects what it cannot do", () =>
		on(
			Effect.gen(function* () {
				const { trace, router } = yield* setup
				const message = (options: Json) => Effect.map(Effect.flip(trace(options)), (error) => error.message)
				expect(yield* message({ tracer: "4byteTracer" })).toContain("callTracer or prestateTracer")
				expect(yield* message({ tracer: "constructor" })).toContain("not supported")
				expect(yield* message({ tracer: "callTracer", tracerConfig: 1 })).toContain("must be an object")
				expect(yield* message(calls({ diffMode: true }))).toContain("diffMode")
				expect(yield* message(prestate({ diffMode: "yes" }))).toContain("true or false")
				const unknown = yield* Effect.flip(router("debug_traceTransaction", [slot(1), calls()]))
				expect(unknown.message).toBe(`Transaction ${slot(1)} not found`)
			}),
		),
	)

	it.effect("lists every step without a tracer", () =>
		on(
			Effect.gen(function* () {
				const { code, trace } = yield* setup
				yield* code("00")
				for (const options of [{}, { tracer: "" }, { tracer: null }])
					expect(yield* trace(options)).toHaveProperty("structLogs")
				expect(yield* trace({ tracer: "callTracer" })).toMatchObject({ type: "CALL", to: TARGET })
			}),
		),
	)
})
