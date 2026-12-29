import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { hexToBytes } from "../evm/conversions.js"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { methodRouter } from "../procedures/router.js"
import { decodeSignedTransaction, sendRawTransactionHandler } from "./sendRawTransaction.js"

// The signed transaction from EIP-155: chain 1, nonce 9, 20 gwei, one ether.
const R = "28ef61340bd939bc2195fe537567866003e1a15d3c71ff63e1590620aa636276"
const S = "67cbe9d8997f761aecb703304b3800ccf555c9f3dc64214b297fb1966a3b6d83"
const BODY = "f86c098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a764000080"
const RAW = `0x${BODY}25a0${R}a0${S}`
const HASH = "0x33469b22e9f636356c4160a87eb19df52b7412e8eac32a4a55ffe88ea8350788"
const SENDER = "0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4f"
const RECIPIENT = "0x3535353535353535353535353535353535353535"
const ETHER = 10n ** 18n

const onChainOne = Effect.provide(TevmNode.LocalTest({ chainId: 1n }))
const fund = (nonce: bigint, balance = 2n * ETHER) =>
	Effect.gen(function* () {
		const node = yield* TevmNodeService
		const address = hexToBytes(SENDER)
		const account = yield* node.hostAdapter.getAccount(address)
		yield* node.hostAdapter.setAccount(address, { ...account, nonce, balance })
		return node
	})

describe("sendRawTransactionHandler", () => {
	it.effect("runs a published transaction from an account the node does not manage", () =>
		Effect.gen(function* () {
			const node = yield* fund(9n)
			expect(yield* sendRawTransactionHandler(node)(RAW)).toEqual({ hash: HASH })
			const sender = yield* node.hostAdapter.getAccount(hexToBytes(SENDER))
			expect(sender).toMatchObject({ nonce: 10n, balance: ETHER - 21_000n * 20_000_000_000n })
			expect((yield* node.hostAdapter.getAccount(hexToBytes(RECIPIENT))).balance).toBe(ETHER)

			const route = methodRouter(node)
			expect(yield* route("eth_getTransactionByHash", [HASH])).toMatchObject({
				from: SENDER,
				type: "0x0",
				chainId: "0x1",
				v: "0x25",
				r: `0x${R}`,
				s: `0x${S}`,
			})
			expect(yield* route("eth_getTransactionReceipt", [HASH])).toMatchObject({ status: "0x1", from: SENDER })

			// The same bytes cannot run twice.
			expect((yield* Effect.flip(sendRawTransactionHandler(node)(RAW)))._tag).toBe("NonceTooLowError")
		}).pipe(onChainOne),
	)

	it.effect("rejects a transaction that this node could not have accepted from the network", () =>
		Effect.gen(function* () {
			const rejection = (nonce: bigint, balance?: bigint) =>
				Effect.gen(function* () {
					const node = yield* fund(nonce, balance)
					const error = yield* Effect.flip(sendRawTransactionHandler(node)(RAW))
					const after = yield* node.hostAdapter.getAccount(hexToBytes(SENDER))
					expect(after.nonce).toBe(nonce)
					return String("message" in error ? error.message : error)
				})
			expect(yield* rejection(10n)).toBe("nonce too low: expected 10, got 9")
			expect(yield* rejection(9n, ETHER)).toMatch(/^insufficient funds/)

			// A signed gas price is a cap: 20 gwei cannot pay a base fee of 21 gwei.
			const node = yield* TevmNodeService
			yield* methodRouter(node)("anvil_setNextBlockBaseFeePerGas", ["0x4e3b29200"])
			expect(yield* rejection(9n)).toBe(
				"max fee per gas less than block base fee: maxFeePerGas 20000000000, baseFee 21000000000",
			)
		}).pipe(onChainOne),
	)

	it.effect("keeps a transaction for a later nonce until its turn", () =>
		Effect.gen(function* () {
			const node = yield* fund(8n)
			const route = methodRouter(node)
			expect(yield* sendRawTransactionHandler(node)(RAW)).toEqual({ hash: HASH })
			expect(yield* route("txpool_status", [])).toEqual({ pending: "0x0", queued: "0x1" })
			expect(yield* route("eth_getTransactionByHash", [HASH])).toMatchObject({ nonce: "0x9", blockHash: null })
			expect(yield* route("eth_getTransactionReceipt", [HASH])).toBeNull()
			expect((yield* node.hostAdapter.getAccount(hexToBytes(RECIPIENT))).balance).toBe(0n)

			// The transaction in between comes from an unlocked account instead of the same key.
			yield* route("anvil_impersonateAccount", [SENDER])
			yield* route("eth_sendTransaction", [{ from: SENDER, to: RECIPIENT, gas: "0x5208", nonce: "0x8" }])
			expect(yield* route("eth_getTransactionReceipt", [HASH])).toMatchObject({ status: "0x1", blockNumber: "0x2" })
			expect(yield* route("txpool_status", [])).toEqual({ pending: "0x0", queued: "0x0" })
			expect((yield* node.hostAdapter.getAccount(hexToBytes(SENDER))).nonce).toBe(10n)
		}).pipe(onChainOne),
	)

	it.effect("drops a queued transaction that can no longer pay", () =>
		Effect.gen(function* () {
			const node = yield* fund(8n)
			const route = methodRouter(node)
			yield* sendRawTransactionHandler(node)(RAW)
			yield* route("anvil_impersonateAccount", [SENDER])
			const spend = { from: SENDER, to: RECIPIENT, gas: "0x5208", value: "0xde0b6b3a7640000", nonce: "0x8" }
			expect(yield* route("eth_sendTransaction", [spend])).toMatch(/^0x/)
			expect(yield* route("eth_getTransactionByHash", [HASH])).toBeNull()
			expect(yield* route("txpool_status", [])).toEqual({ pending: "0x0", queued: "0x0" })
		}).pipe(onChainOne),
	)

	it.effect("rejects a transaction for another chain", () =>
		Effect.gen(function* () {
			const node = yield* fund(9n)
			const error = yield* Effect.flip(sendRawTransactionHandler(node)(RAW))
			expect(error).toMatchObject({ message: "Transaction is for chain 1, but this node runs chain 31337" })
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})

describe("decodeSignedTransaction", () => {
	it.effect("reads the published fields, sender and hash", () =>
		Effect.gen(function* () {
			expect(yield* decodeSignedTransaction(RAW)).toEqual({
				params: {
					from: SENDER,
					to: RECIPIENT,
					nonce: 9n,
					gas: 21_000n,
					gasPrice: 20_000_000_000n,
					value: ETHER,
					data: "0x",
				},
				envelope: {
					hash: HASH,
					raw: RAW,
					type: 0,
					chainId: 1n,
					signature: { v: 37n, r: BigInt(`0x${R}`), s: BigInt(`0x${S}`) },
				},
			})
		}),
	)

	it.effect("rejects every second encoding of the same transaction", () =>
		Effect.gen(function* () {
			// Negating s and flipping the parity signs the same content for the same sender.
			const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
			const negated = (order - BigInt(`0x${S}`)).toString(16)
			for (const raw of [`0x${BODY}26a0${R}a0${negated}`, `${RAW}00`]) {
				expect((yield* Effect.flip(decodeSignedTransaction(raw))).message).toMatch(/^Invalid signed transaction: /)
			}
		}),
	)

	it.effect("names the reason for bytes it cannot run", () =>
		Effect.gen(function* () {
			const reason = (raw: string) => Effect.map(Effect.flip(decodeSignedTransaction(raw)), ({ message }) => message)
			expect(yield* reason("0x03c0")).toBe("Blob (type 3) transactions are not supported")
			expect(yield* reason("0x04c0")).toMatch(/^Invalid signed transaction/)
			for (const raw of ["0x", "0xzz", "0x05c0", "0x02c0", RAW.slice(0, -2)]) {
				expect(yield* reason(raw)).toMatch(/^Invalid signed transaction: /)
			}
		}),
	)
})
