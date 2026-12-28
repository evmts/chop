import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { decodeSignedTransaction } from "../handlers/sendRawTransaction.js"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "./router.js"

const A = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
const TO = `0x${"22".repeat(20)}`
const STRANGER = `0x${"33".repeat(20)}`
const HELLO = "0x68656c6c6f"
const GWEI = 10n ** 9n
const local = Effect.provide(TevmNode.LocalTest())

const setup = Effect.map(TevmNodeService, (node) => {
	const rpc = (method: string, ...params: unknown[]) => methodRouter(node)(method, params)
	const rejection = (method: string, ...params: unknown[]) => Effect.flip(rpc(method, ...params))
	const transaction = (hash: unknown) =>
		Effect.map(rpc("eth_getTransactionByHash", hash), (tx) => tx as Record<string, string>)
	return { node, rpc, rejection, transaction }
})

const typed = (value: unknown) => ({
	types: { EIP712Domain: [{ name: "name", type: "string" }], M: [{ name: "x", type: "uint256" }] },
	primaryType: "M",
	domain: { name: "d" },
	message: { x: value },
})

describe("message signing", () => {
	// Both expected signatures come from Anvil 1.5.1.
	it.effect("signs a message like Anvil", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			const signature =
				"0xf16ea9a3478698f695fd1401bfe27e9e4a7e8e3da94aa72b021125e31fa899cc573c48ea3fe1d4ab61a9db10c19032026e3ed2dbccba5a178235ac27f94504311c"
			expect(yield* rpc("personal_sign", HELLO, A)).toBe(signature)
			expect(yield* rpc("eth_sign", A, HELLO)).toBe(signature)
			expect(yield* rpc("personal_sign", "0x", A)).toMatch(/^0x[0-9a-f]{128}1[bc]$/)
		}).pipe(local),
	)

	it.effect("signs typed data like Anvil, from an object or from JSON", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			const signature =
				"0x28888923b8e2dc3ee933de95a4d26ee1e587f5b3befeebc4084ee30a3fd234412c3e7c4c4f2b9eb707e8a0796a463aed5982f9b7aa83b35ebf2db0dc9ea801271c"
			for (const value of [1, "1", "0x1"]) {
				expect(yield* rpc("eth_signTypedData_v4", A, typed(value))).toBe(signature)
				expect(yield* rpc("eth_signTypedData_v4", A, JSON.stringify(typed(value)))).toBe(signature)
			}
		}).pipe(local),
	)

	it.effect("signs only what it can read, for accounts whose key it has", () =>
		Effect.gen(function* () {
			const { rpc, rejection } = yield* setup
			yield* rpc("anvil_impersonateAccount", STRANGER)
			const cases = [
				["personal_sign", HELLO, STRANGER],
				["personal_sign", A, HELLO],
				["personal_sign", "hello", A],
				["personal_sign", "0x123", A],
				["personal_sign"],
				["eth_sign", STRANGER, HELLO],
				["eth_signTypedData_v4", STRANGER, typed(1)],
				["eth_signTypedData_v4", A, "{"],
				["eth_signTypedData_v4", A],
				["eth_signTypedData_v4", A, typed(2 ** 53)],
				["eth_signTypedData_v4", A, { ...typed(1), primaryType: "Missing" }],
				["eth_signTypedData_v4", A, typed("one")],
				["eth_signTransaction", { from: STRANGER, to: TO }],
			] as const
			for (const [method, ...params] of cases) {
				expect([method, params, (yield* rejection(method, ...params))._tag]).toEqual([
					method,
					params,
					"InvalidParamsError",
				])
			}
		}).pipe(local),
	)
})

describe("transaction signing", () => {
	const cases = [
		["0x2", { maxFeePerGas: 1n * GWEI, maxPriorityFeePerGas: 0n }, {}],
		["0x2", { maxFeePerGas: 1n * GWEI + 7n, maxPriorityFeePerGas: 7n }, { maxPriorityFeePerGas: "0x7" }],
		["0x2", { maxFeePerGas: 1n * GWEI, maxPriorityFeePerGas: 0n }, { accessList: [{ address: TO, storageKeys: [] }] }],
		["0x1", { gasPrice: 2n * GWEI }, { gasPrice: "0x77359400", accessList: [] }],
		["0x1", { gasPrice: 1n * GWEI }, { type: "0x1" }],
		["0x0", { gasPrice: 2n * GWEI }, { gasPrice: "0x77359400" }],
		["0x0", { gasPrice: 1n * GWEI }, { type: "0x0" }],
	] as const

	it.effect("gives a sent transaction the hash, type and signature of its signed bytes", () =>
		Effect.gen(function* () {
			const { rpc, transaction } = yield* setup
			for (const [type, fees, fields] of cases) {
				const tx = { from: A, to: TO, value: "0x5", ...fields }
				const raw = (yield* rpc("eth_signTransaction", tx)) as string
				const { params, envelope } = yield* decodeSignedTransaction(raw)
				expect(params).toMatchObject({ from: A, to: TO, value: 5n, gas: 10_000_000n, ...fees })

				const hash = yield* rpc("eth_sendTransaction", tx)
				expect(hash).toBe(envelope.hash)
				const { r, s, v } = envelope.signature
				const hex = (value: bigint) => `0x${value.toString(16)}`
				const found = yield* transaction(hash)
				expect(found).toMatchObject({ type, chainId: "0x7a69", r: hex(r), s: hex(s), v: hex(v) })
				// Foundry does not recognize a transaction of these types without the field.
				expect("accessList" in found).toBe(type !== "0x0")
			}
		}).pipe(local),
	)

	it.effect("signs a deployment that another node accepts", () =>
		Effect.gen(function* () {
			const { rpc } = yield* setup
			const raw = yield* rpc("eth_signTransaction", { from: A, data: "0x600160005360016000f3" })
			const hash = yield* rpc("eth_sendRawTransaction", raw)
			const receipt = (yield* rpc("eth_getTransactionReceipt", hash)) as { status: string; contractAddress: string }
			expect(receipt.status).toBe("0x1")
			expect(yield* rpc("eth_getCode", receipt.contractAddress)).toBe("0x01")
		}).pipe(local),
	)

	it.effect("gives impersonated senders distinct hashes and no signature", () =>
		Effect.gen(function* () {
			const { rpc, transaction } = yield* setup
			const hashes = new Set<unknown>()
			for (const from of [STRANGER, `0x${"44".repeat(20)}`]) {
				yield* rpc("anvil_impersonateAccount", from)
				yield* rpc("anvil_setBalance", from, "0xde0b6b3a7640000")
				for (const value of ["0x1", "0x2"]) {
					const hash = yield* rpc("eth_sendTransaction", { from, to: TO, value })
					hashes.add(hash)
					expect(hash).toMatch(/^0x[0-9a-f]{64}$/)
					expect(yield* transaction(hash)).toMatchObject({
						from,
						type: "0x2",
						chainId: "0x7a69",
						v: "0x0",
						r: "0x0",
						s: "0x0",
					})
				}
			}
			expect(hashes.size).toBe(4)
		}).pipe(local),
	)

	it.effect("rejects what it would have to change before signing", () =>
		Effect.gen(function* () {
			const { rpc, rejection } = yield* setup
			for (const fields of [
				{ type: "0x3" },
				{ type: "0x4" },
				{ blobVersionedHashes: [] },
				{ authorizationList: [] },
				{ chainId: "0x1" },
				{ value: "five" },
				{ from: undefined },
			]) {
				for (const method of ["eth_sendTransaction", "eth_signTransaction"]) {
					const error = yield* rejection(method, { from: A, to: TO, ...fields })
					expect([fields, error._tag]).toEqual([fields, "InvalidParamsError"])
				}
			}
			const tip = { maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x3b9aca01" }
			expect(yield* rejection("eth_sendTransaction", { from: A, to: TO, ...tip })).toMatchObject({
				message: expect.stringContaining("maxPriorityFeePerGas is higher than maxFeePerGas"),
			})
			expect(yield* rpc("eth_getTransactionCount", A)).toBe("0x0")
		}).pipe(local),
	)
})
