import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { addr, authorization, Transaction } from "micro-eth-signer"
import { expect } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "../procedures/router.js"

type Json = Record<string, unknown>

const KEY = `0x${"0b".repeat(32)}`
const SIGNER = addr.fromPrivateKey(KEY).toLowerCase()
const WALLET = `0x${"7a".repeat(20)}`
const NOBODY = `0x${"0".repeat(40)}`
const DELEGATED = `0xef0100${WALLET.slice(2)}`
const word = (value: number) => `0x${value.toString(16).padStart(64, "0")}`
const hex = (value: bigint | number) => `0x${value.toString(16)}`

const sign = (nonce: number, address = WALLET, chainId = 31337n) =>
	authorization.sign({ chainId, address, nonce: BigInt(nonce) }, KEY, false)
const authorize = (nonce: number, address?: string, chainId?: bigint) => {
	const { chainId: chain, address: to, nonce: due, yParity = 0, r, s } = sign(nonce, address, chainId)
	return { chainId: hex(chain), address: to, nonce: hex(due), yParity: hex(yParity), r: hex(r), s: hex(s) }
}

const setup = Effect.gen(function* () {
	const router = methodRouter(yield* TevmNodeService)
	const rpc = <A = unknown>(method: string, ...params: unknown[]) =>
		Effect.map(router(method, params), (result) => result as A)
	const [from = ""] = yield* rpc<string[]>("eth_accounts")
	// Stores the first word of its calldata in slot 0. A single byte makes it revert instead.
	yield* rpc("anvil_setCode", WALLET, "0x36600114600c575f355f55005b5f5ffd")
	const send = (fields: Json) =>
		Effect.gen(function* () {
			const hash = yield* rpc("eth_sendTransaction", { from, to: WALLET, gas: "0x30d40", ...fields })
			const { status, gasUsed } = yield* rpc<{ status: string; gasUsed: string }>("eth_getTransactionReceipt", hash)
			return { hash, status, gasUsed: Number(gasUsed) }
		})
	return {
		rpc,
		from,
		send,
		code: () => rpc("eth_getCode", SIGNER),
		nonce: () => rpc("eth_getTransactionCount", SIGNER),
	}
})
const local = Effect.provide(TevmNode.LocalTest())

describe("set-code transactions", () => {
	it.effect("refund part of the price of an authorization only for an account that exists", () =>
		Effect.gen(function* () {
			const { rpc, from, send, code } = yield* setup
			yield* rpc("anvil_setCode", WALLET, "0x00")
			const created = yield* send({ authorizationList: [authorize(0)] })
			expect(created.gasUsed).toBe(21_000 + 25_000)
			expect(yield* code()).toBe(DELEGATED)
			const existing = yield* send({ authorizationList: [authorize(1)] })
			// The refund of 12,500 is more than a fifth of the gas.
			expect(existing.gasUsed).toBe(46_000 - 46_000 / 5)
			expect(yield* rpc("eth_getTransactionByHash", created.hash)).toMatchObject({
				type: "0x4",
				from,
				authorizationList: [authorize(0)],
			})
		}).pipe(local),
	)

	it.effect("keep a delegation when the call fails, and run its code later", () =>
		Effect.gen(function* () {
			const { rpc, send, code, nonce } = yield* setup
			const failed = yield* send({ to: SIGNER, data: "0x01", authorizationList: [authorize(0)] })
			expect(failed.status).toBe("0x0")
			expect(yield* code()).toBe(DELEGATED)
			expect(yield* nonce()).toBe("0x1")
			expect((yield* send({ to: SIGNER, data: word(7) })).status).toBe("0x1")
			expect(yield* rpc("eth_getStorageAt", SIGNER, "0x0")).toBe(word(7))
			yield* send({ authorizationList: [authorize(1, NOBODY)] })
			expect(yield* code()).toBe("0x")
		}).pipe(local),
	)

	it.effect("ignore authorizations that do not apply", () =>
		Effect.gen(function* () {
			const { rpc, send, code, nonce } = yield* setup
			const valid = authorize(0)
			for (const item of [authorize(1), authorize(0, WALLET, 1n)]) {
				expect((yield* send({ authorizationList: [item] })).status).toBe("0x1")
				expect(yield* code()).toBe("0x")
			}
			for (const damage of [{ r: "0x0" }, { s: hex(2n ** 255n) }, { yParity: "0x5" }, { nonce: hex(2n ** 64n - 1n) }]) {
				const call = { to: WALLET, authorizationList: [{ ...valid, ...damage }] }
				const before = yield* rpc("debug_traceCall", call, "latest", { tracer: "prestateTracer" })
				expect(before).not.toHaveProperty(SIGNER)
			}
			// A contract cannot delegate.
			yield* rpc("anvil_setCode", SIGNER, "0x00")
			yield* send({ authorizationList: [valid] })
			expect(yield* code()).toBe("0x00")
			yield* rpc("anvil_setCode", SIGNER, "0x")
			// Later authorizations of a signer build on earlier ones. Chain zero means every chain.
			yield* send({ authorizationList: [valid, authorize(1, NOBODY), authorize(2, WALLET, 0n)] })
			expect(yield* code()).toBe(DELEGATED)
			expect(yield* nonce()).toBe("0x3")
		}).pipe(local),
	)

	it.effect("count the nonce of a sender that delegates itself, also when the call fails", () =>
		Effect.gen(function* () {
			const { rpc, code, nonce } = yield* setup
			yield* rpc("anvil_setBalance", SIGNER, "0xde0b6b3a7640000")
			for (const [index, data] of [word(3), "0x01"].entries()) {
				const start = index * 2
				const tx = new Transaction("eip7702", {
					...{ chainId: 31337n, nonce: BigInt(start), to: SIGNER, value: 0n, data, gasLimit: 200_000n },
					...{ maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 0n, accessList: [] },
					authorizationList: [sign(start + 1)],
				})
				const hash = yield* rpc("eth_sendRawTransaction", tx.signBy(KEY, false).toHex())
				expect(yield* nonce()).toBe(hex(start + 2))
				expect(yield* code()).toBe(DELEGATED)
				const diff = { tracer: "prestateTracer", tracerConfig: { diffMode: true } }
				const { pre, post } = yield* rpc<Record<string, Record<string, Json>>>("debug_traceTransaction", hash, diff)
				expect(pre?.[SIGNER]?.nonce).toBe(start === 0 ? undefined : start)
				expect(post?.[SIGNER]).toMatchObject({ nonce: start + 2, balance: yield* rpc("eth_getBalance", SIGNER) })
			}
			expect(yield* rpc("eth_getStorageAt", SIGNER, "0x0")).toBe(word(3))
		}).pipe(local),
	)

	it.effect("apply to calls, estimates and traces without a trace in the state", () =>
		Effect.gen(function* () {
			const { rpc, from, code } = yield* setup
			const call = { from, to: SIGNER, data: word(7), authorizationList: [authorize(0)] }
			const estimate = Number(yield* rpc("eth_estimateGas", call))
			// The authorization, a cold slot that gets its first value, and a few cheap steps.
			const expected = 21_140 + 25_000 + 22_100
			expect(estimate).toBeGreaterThan(expected)
			expect(estimate).toBeLessThan(expected + 100)
			const { gasUsed } = yield* rpc<{ gasUsed: string }>("debug_traceCall", call, "latest", { tracer: "callTracer" })
			expect(Number(gasUsed)).toBe(estimate)
			const { structLogs } = yield* rpc<{ structLogs: unknown[] }>("debug_traceCall", call, "latest")
			expect(structLogs.length).toBeGreaterThan(5)
			const revert = yield* Effect.flip(rpc("eth_call", { ...call, data: "0x01" }))
			expect(revert).toMatchObject({ _tag: "CallRevertedError" })
			const diff = { tracer: "prestateTracer", tracerConfig: { diffMode: true } }
			const { post } = yield* rpc<{ post: Json }>("debug_traceCall", call, "latest", diff)
			expect(post[SIGNER]).toEqual({ nonce: 1, code: DELEGATED, storage: { [word(0)]: word(7) } })
			expect(yield* code()).toBe("0x")
		}).pipe(local),
	)

	it.effect("must be complete", () =>
		Effect.gen(function* () {
			const { rpc, from } = yield* setup
			const reason = (fields: Json) =>
				Effect.map(Effect.flip(rpc("eth_sendTransaction", { from, to: WALLET, ...fields })), ({ message }) => message)
			const authorizationList = [authorize(0)]
			for (const fields of [{ type: "0x4" }, { authorizationList: [] }, { type: "0x2", authorizationList }]) {
				expect(yield* reason(fields)).toContain("authorizationList")
			}
			expect(yield* reason({ authorizationList, to: undefined })).toContain("recipient")
			expect(yield* reason({ authorizationList, gasPrice: "0x77359400" })).toContain("gasPrice")
			for (const damage of [{ r: undefined }, { nonce: 1 }, { address: "0x12" }]) {
				expect(yield* reason({ authorizationList: [{ ...authorize(0), ...damage }] })).toContain("must hold entries")
			}
			// Some clients send v instead of yParity, with or without the old offset.
			const { yParity, ...rest } = authorize(0)
			yield* rpc("eth_sendTransaction", {
				from,
				to: WALLET,
				authorizationList: [{ ...rest, v: hex(Number(yParity) + 27) }],
			})
			expect(yield* rpc("eth_getCode", SIGNER)).toBe(DELEGATED)
		}).pipe(local),
	)
})
