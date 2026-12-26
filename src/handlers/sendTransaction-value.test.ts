import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vitest"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { estimateGasHandler } from "./estimateGas.js"
import { sendTransactionHandler } from "./sendTransaction.js"

const CONTRACT = `0x${"c0".repeat(20)}`
// CREATE addresses of anvil account 0 at nonces 0 and 1
const CREATED_0 = "0x5fbdb2315678afecb367f032d93f642f64180aa3"
const CREATED_1 = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"
const SLOT_0 = new Uint8Array(32)

const VALUE = 1_000n
const GAS = 200_000n
// Genesis base fee is 1 gwei, so the sender pays 1 + 2 gwei, below the 5 gwei cap.
const FEES = { maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n }
const PRICE = 3_000_000_000n

// slot0 += 1, then REVERT when calldata is non-empty:
//   PUSH1 0 SLOAD PUSH1 1 ADD PUSH1 0 SSTORE CALLDATASIZE PUSH1 0x0e JUMPI STOP
//   0e JUMPDEST PUSH1 0 PUSH1 0 REVERT
const COUNTER = "0x60005460010160005536600e57005b60006000fd"
// SSTORE(0, 42) CODECOPY(0, 0x11, 0x14) RETURN(0, 0x14), followed by COUNTER
const COUNTER_INIT = `0x602a6000556014601160003960146000f3${COUNTER.slice(2)}`

// STOP: a constructor that deploys an account with empty code
const DEPLOY_NOTHING = "0x00"

const setup = Effect.gen(function* () {
	const node = yield* TevmNodeService
	const from = node.accounts[0]?.address ?? ""
	const account = (address: string) => node.hostAdapter.getAccount(hexToBytes(address))
	const slot0 = (address: string) => node.hostAdapter.getStorage(hexToBytes(address), SLOT_0)
	const fund = (address: string, balance: bigint) =>
		Effect.gen(function* () {
			yield* node.hostAdapter.setAccount(hexToBytes(address), { ...(yield* account(address)), balance })
		})

	/** Send from account 0 and return the receipt with the sender's balance and nonce changes. */
	const send = (tx: { to?: string; data?: string; value?: bigint; gas?: bigint }) =>
		Effect.gen(function* () {
			const before = yield* account(from)
			const { hash } = yield* sendTransactionHandler(node)({ from, gas: GAS, ...FEES, ...tx })
			const after = yield* account(from)
			return {
				receipt: yield* node.txPool.getReceipt(hash),
				spent: before.balance - after.balance,
				nonceDelta: after.nonce - before.nonce,
			}
		})
	return { node, from, account, slot0, fund, send }
})

describe("sendTransactionHandler — value sent to a contract", () => {
	/** Install `code` with 5 wei, nonce 1 and slot0 = 42, then call it with VALUE. */
	const callWithValue = (code: string, tx: { data?: string; gas?: bigint } = {}) =>
		Effect.gen(function* () {
			const { node, account, slot0, send } = yield* setup
			yield* node.hostAdapter.setAccount(hexToBytes(CONTRACT), {
				nonce: 1n,
				balance: 5n,
				code: hexToBytes(code),
				codeHash: new Uint8Array(32).fill(1),
			})
			yield* node.hostAdapter.setStorage(hexToBytes(CONTRACT), SLOT_0, 42n)
			const sent = yield* send({ to: CONTRACT, value: VALUE, ...tx })
			const contract = yield* account(CONTRACT)
			expect(sent.nonceDelta).toBe(1n)
			expect(sent.receipt.effectiveGasPrice).toBe(PRICE)
			expect(contract.nonce).toBe(1n)
			expect(bytesToHex(contract.code)).toBe(code)
			return { ...sent, balance: contract.balance, stored: yield* slot0(CONTRACT) }
		})

	it.effect("a successful call moves the value once and keeps the storage write", () =>
		Effect.gen(function* () {
			const { receipt, spent, balance, stored } = yield* callWithValue(COUNTER)
			expect(receipt.status).toBe(1)
			expect(balance).toBe(5n + VALUE)
			expect(stored).toBe(43n)
			expect(spent).toBe(VALUE + receipt.gasUsed * PRICE)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("a reverted call returns the value and unused gas but still charges execution", () =>
		Effect.gen(function* () {
			const { receipt, spent, balance, stored } = yield* callWithValue(COUNTER, { data: "0x01" })
			expect(receipt.status).toBe(0)
			expect(balance).toBe(5n)
			expect(stored).toBe(42n)
			// 21000 base + 16 for the calldata byte is the intrinsic cost
			expect(receipt.gasUsed).toBeGreaterThan(21_016n)
			expect(receipt.gasUsed).toBeLessThan(GAS)
			expect(spent).toBe(receipt.gasUsed * PRICE)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	for (const [name, code, gas] of [
		// SSTORE(0, 7) INVALID
		["an invalid opcode", "0x6007600055fe", GAS],
		// SSTORE(1, 7) STOP, with 9000 gas left after the intrinsic cost
		["running out of gas", "0x600760015500", 30_000n],
	] as const) {
		it.effect(`${name} returns the value and consumes the whole gas limit`, () =>
			Effect.gen(function* () {
				const { receipt, spent, balance, stored } = yield* callWithValue(code, { gas })
				expect(receipt.status).toBe(0)
				expect(receipt.gasUsed).toBe(gas)
				expect(balance).toBe(5n)
				expect(stored).toBe(42n)
				expect(spent).toBe(gas * PRICE)
			}).pipe(Effect.provide(TevmNode.LocalTest())),
		)
	}
})

describe("sendTransactionHandler — value sent to a constructor", () => {
	// SSTORE(0, 42) RETURN(0, 0x20): deploys 32 zero bytes, which costs 6400 deposit gas
	const DEPLOY_32 = "0x602a60005560206000f3"

	it.effect("adds the endowment to ether already held by the CREATE address", () =>
		Effect.gen(function* () {
			const { account, slot0, fund, send } = yield* setup
			yield* fund(CREATED_0, 5n)
			const { receipt, spent, nonceDelta } = yield* send({ data: COUNTER_INIT, value: VALUE })
			expect(receipt).toMatchObject({ status: 1, contractAddress: CREATED_0 })
			expect(nonceDelta).toBe(1n)
			expect(spent).toBe(VALUE + receipt.gasUsed * PRICE)

			const created = yield* account(CREATED_0)
			expect(created.balance).toBe(5n + VALUE)
			expect(created.nonce).toBe(1n)
			expect(bytesToHex(created.code)).toBe(COUNTER)
			expect(yield* slot0(CREATED_0)).toBe(42n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	for (const { name, data, gas, burnsAll } of [
		// SSTORE(0, 42) REVERT(0, 0)
		{ name: "a revert", data: "0x602a60005560006000fd", gas: GAS, burnsAll: false },
		// SSTORE(0, 42) MSTORE(0, 0xef) RETURN(0x1f, 1): runtime code 0xef is rejected by EIP-3541
		{ name: "code starting with 0xef", data: "0x602a60005560ef6000526001601ff3", gas: GAS, burnsAll: true },
		// Covers the constructor but not the 6400 deposit gas on top of it
		{ name: "unaffordable code deposit", data: DEPLOY_32, gas: 79_000n, burnsAll: true },
	]) {
		it.effect(`${name} returns the endowment, creates nothing and uses up the nonce`, () =>
			Effect.gen(function* () {
				const { node, from, account, slot0, fund, send } = yield* setup
				yield* fund(CREATED_0, 5n)
				yield* Effect.flip(estimateGasHandler(node)({ from, data, gas, value: VALUE }))
				const { receipt, spent, nonceDelta } = yield* send({ data, gas, value: VALUE })
				expect(receipt).toMatchObject({ status: 0, contractAddress: null })
				expect(receipt.gasUsed === gas).toBe(burnsAll)
				expect(spent).toBe(receipt.gasUsed * PRICE)
				expect(nonceDelta).toBe(1n)

				const target = yield* account(CREATED_0)
				expect(target).toMatchObject({ balance: 5n, nonce: 0n })
				expect(target.code).toHaveLength(0)
				expect(yield* slot0(CREATED_0)).toBe(0n)

				// The next deployment, now with enough gas, lands at the nonce 1 address.
				const retry = yield* send({ data: DEPLOY_32, gas: 82_000n, value: VALUE })
				expect(retry.receipt).toMatchObject({ status: 1, contractAddress: CREATED_1 })
				expect((yield* account(CREATED_1)).balance).toBe(VALUE)
			}).pipe(Effect.provide(TevmNode.LocalTest())),
		)
	}
})

describe("sendTransactionHandler — transitions across accounts and snapshots", () => {
	it.effect("a self-transfer costs only gas and increments the nonce once", () =>
		Effect.gen(function* () {
			const { from, send } = yield* setup
			const { receipt, spent, nonceDelta } = yield* send({ to: from, value: VALUE })
			expect(receipt).toMatchObject({ status: 1, gasUsed: 21_000n })
			expect(spent).toBe(21_000n * PRICE)
			expect(nonceDelta).toBe(1n)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)

	it.effect("reverting a snapshot undoes calls and deployments, and execution resumes from the old state", () =>
		Effect.gen(function* () {
			const { node, account, slot0, send } = yield* setup
			yield* send({ data: COUNTER_INIT, value: 7n })
			const before = yield* node.hostAdapter.dumpState()
			const snapshot = yield* node.snapshotManager.take()

			yield* send({ to: CREATED_0, value: VALUE })
			yield* send({ to: CREATED_0, value: VALUE })
			const deployed = yield* send({ data: COUNTER_INIT, value: VALUE })
			// nonce 0 was the first deployment, so this one is at nonce 3
			const created = deployed.receipt.contractAddress ?? ""
			expect(created).not.toBe(CREATED_0)
			expect((yield* account(created)).balance).toBe(VALUE)
			expect(yield* slot0(CREATED_0)).toBe(44n)
			expect((yield* account(CREATED_0)).balance).toBe(7n + 2n * VALUE)

			yield* node.snapshotManager.revert(snapshot)
			expect(yield* node.hostAdapter.dumpState()).toEqual(before)
			expect((yield* account(created)).code).toHaveLength(0)
			expect(yield* slot0(created)).toBe(0n)

			// SLOAD must see the restored counter, and CREATE the restored nonce.
			yield* send({ data: DEPLOY_NOTHING })
			expect((yield* account(CREATED_1)).nonce).toBe(1n)
			yield* send({ to: CREATED_0, value: VALUE })
			expect(yield* slot0(CREATED_0)).toBe(43n)
			expect((yield* account(CREATED_0)).balance).toBe(7n + VALUE)
		}).pipe(Effect.provide(TevmNode.LocalTest())),
	)
})
