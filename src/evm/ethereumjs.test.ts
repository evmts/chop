import { it } from "@effect/vitest"
import { Cause, Effect, Exit } from "effect"
import * as fc from "fast-check"
import { describe, expect } from "vitest"
import { bigintToBytes32, bytesToBigint, bytesToHex, hexToBytes } from "./conversions.js"
import { WasmExecutionError } from "./errors.js"
import { EvmLive } from "./ethereumjs.js"
import { hostFromReads } from "./host-state.js"
import { EvmWasmService, type ExecuteParams, type HostAccount, type HostCallbacks } from "./wasm.js"

const address = (n: number) => Uint8Array.from({ length: 20 }, (_, i) => (i === 19 ? n : 0))
const key = (n: number) => bytesToHex(address(n))
const sender = address(0xa1)
const target = address(0xb1)
const code = (hex: string) => hexToBytes(`0x${hex}`)
const none = new Uint8Array(0)

/** Host with the given accounts. Every slot of account n reads as `slot`. */
const world = (accounts: Record<string, Partial<HostAccount>>, slot = 0n): HostCallbacks => ({
	onAccountRead: (at) => Effect.succeed({ nonce: 0n, balance: 0n, code: none, ...accounts[bytesToHex(at)] }),
	onStorageRead: () => Effect.succeed(bigintToBytes32(slot)),
})
const run = (params: ExecuteParams, host: HostCallbacks = {}, hardfork = "prague") =>
	Effect.flatMap(EvmWasmService, (evm) => evm.executeAsync(params, host)).pipe(Effect.provide(EvmLive(hardfork)))
/** Return the word on top of the stack. */
const RET = "5f5260205ff3"
/** CALL(gas, 0xNN, value, 0, 0, 0, 0) */
const call = (to: string, value = "5f") => `5f5f5f5f${value}60${to}5af1`

describe("EvmLive", () => {
	it.effect("moves value before the code runs and withholds prepaid gas", () =>
		Effect.gen(function* () {
			// Return SELFBALANCE and BALANCE(CALLER).
			const params = {
				bytecode: code("475f52333160205260405ff3"),
				caller: sender,
				address: target,
				value: bigintToBytes32(7n),
				prepaidGas: 9n,
			}
			const host = world({ [key(0xa1)]: { balance: 100n }, [key(0xb1)]: { balance: 50n } })
			const { output, accountWrites } = yield* run(params, host)
			expect(bytesToBigint(output.slice(0, 32))).toBe(57n)
			expect(bytesToBigint(output.slice(32))).toBe(84n)
			expect(accountWrites).toEqual([
				{ address: sender, nonce: 1n, balance: 84n },
				{ address: target, nonce: 0n, balance: 57n },
			])
		}),
	)

	it("conserves value for distinct and identical accounts", async () => {
		const amount = fc.bigInt({ min: 0n, max: (1n << 120n) - 1n })
		await fc.assert(
			fc.asyncProperty(amount, amount, amount, amount, fc.boolean(), async (value, gas, spare, prior, self) => {
				const balances = { [key(0xa1)]: { balance: spare + gas + value }, [key(0xb1)]: { balance: prior } }
				const params = {
					bytecode: code("00"),
					caller: sender,
					address: self ? sender : target,
					value: bigintToBytes32(value),
					prepaidGas: gas,
				}
				const { accountWrites = [] } = await Effect.runPromise(run(params, world(balances)))
				const written = new Map(accountWrites.map((write) => [bytesToHex(write.address), write.balance]))
				expect(written.get(key(0xa1))).toBe(self ? spare + value : spare)
				expect(written.get(key(0xb1)) ?? prior).toBe(self ? prior : prior + value)
			}),
			{ numRuns: 200, seed: 750033 },
		)
	})

	it.effect("keeps a caller's writes and drops those of a reverted callee", () =>
		Effect.gen(function* () {
			// Callee: SSTORE(0, 9), LOG0, REVERT. Caller: SSTORE(1, 5), CALL callee, SSTORE(2, result), return RETURNDATASIZE.
			const host = world({ [key(0xb2)]: { code: code("60095f555f5fa05f5ffd") } })
			const result = yield* run(
				{ bytecode: code(`6005600155${call("b2")}6002553d${RET}`), address: target, caller: sender },
				host,
			)
			expect(result.success).toBe(true)
			expect(result.logs).toBeUndefined()
			expect(result.storageWrites).toEqual([
				{ address: target, slot: bigintToBytes32(1n), value: 5n },
				{ address: target, slot: bigintToBytes32(2n), value: 0n },
			])
		}),
	)

	it.effect("reports a revert with its data and any other halt with its reason", () =>
		Effect.gen(function* () {
			const reverted = yield* run({ bytecode: code("602a5f5260205ffd"), gas: 10_000n })
			expect(reverted).toMatchObject({ success: false, output: bigintToBytes32(42n) })
			expect(reverted.halt).toBeUndefined()
			expect(reverted.gasUsed).toBeLessThan(100n)
			for (const [bytecode, halt] of [
				["fe", "invalid opcode"],
				["5b5f56", "out of gas"],
				["01", "stack underflow"],
				["600356", "invalid JUMP"],
			] as const) {
				const halted = yield* run({ bytecode: code(bytecode), gas: 10_000n })
				expect(halted).toMatchObject({ success: false, halt, gasUsed: 10_000n })
				expect(halted.storageWrites).toBeUndefined()
			}
		}),
	)

	it.effect("creates a contract at the address of the transaction nonce", () =>
		Effect.gen(function* () {
			// Init code returns the single byte 0x01.
			const params = { create: true, bytecode: code("60015f5360015ff3"), caller: sender, nonce: 4n }
			const result = yield* run(params, world({}))
			// cast compute-address --nonce 4 0x00000000000000000000000000000000000000a1
			expect(result.createdAddress).toHaveLength(20)
			const created = result.accountWrites?.find(({ code: installed }) => installed)
			expect(created).toEqual({ address: result.createdAddress, nonce: 1n, balance: 0n, code: code("01") })
			const next = yield* run({ ...params, nonce: 5n }, world({}))
			expect(next.createdAddress).not.toEqual(result.createdAddress)
		}),
	)

	it.effect("refuses to create over existing code", () =>
		Effect.gen(function* () {
			const params = { create: true, bytecode: code("00"), caller: sender, gas: 50_000n }
			const { createdAddress = none } = yield* run(params, world({}))
			const occupied = world({ [bytesToHex(createdAddress)]: { code: code("00") } })
			expect(yield* run(params, occupied)).toMatchObject({ success: false, halt: "create collision", gasUsed: 50_000n })
		}),
	)

	it.effect("deletes a contract that selfdestructs in its own creation, and keeps an older one", () =>
		Effect.gen(function* () {
			const doomed = yield* run({ create: true, bytecode: code("33ff"), caller: sender }, world({}))
			expect(doomed.deletedAccounts).toEqual([doomed.createdAddress])
			expect(doomed.accountWrites?.map(({ address: at }) => at)).toEqual([sender])

			const params = { address: target, caller: sender }
			const host = world({ [key(0xb1)]: { balance: 5n, code: code("33ff") } })
			const kept = yield* run(params, host)
			expect(kept.deletedAccounts).toEqual([])
			expect(kept.accountWrites).toContainEqual({ address: target, nonce: 0n, balance: 0n })
			// Before EIP-6780 the same call removed the contract.
			expect((yield* run(params, host, "shanghai")).deletedAccounts).toEqual([target])
		}),
	)

	it.effect("prices SSTORE from the original value and reports the refund", () =>
		Effect.gen(function* () {
			const params = { bytecode: code("5f5f55"), address: target }
			const cleared = yield* run(params, world({}, 7n))
			expect(cleared).toMatchObject({ gasUsed: 5_004n, refund: 4_800n })
			expect(yield* run(params, world({}, 0n))).toMatchObject({ gasUsed: 2_204n, refund: 0n })
		}),
	)

	it.effect("runs stored code, precompiles and plain transfers", () =>
		Effect.gen(function* () {
			const host = world({ [key(0xb1)]: { code: code(`602a${RET}`) } })
			expect((yield* run({ address: target }, host)).output).toEqual(bigintToBytes32(42n))
			const digest = yield* run({ address: address(2), calldata: none }, host)
			expect(bytesToHex(digest.output)).toBe("0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
			expect(yield* run({ address: address(0xee) }, host)).toMatchObject({ success: true, gasUsed: 0n })
		}),
	)

	it.effect("verifies KZG point evaluations, called directly or from a contract", () =>
		Effect.gen(function* () {
			// go-ethereum core/vm/testdata/precompiles/pointEvaluation.json
			const input =
				"01e798154708fe7789429634053cbf9f99b619f9f084048927333fce637f549b564c0a11a0f704f4fc3e8acfe0f8245f0ad1347b378fbf96e206da11a5d3630624d25032e67a7e6a4910df5834b8fe70e6bcfeeac0352434196bdf4b2485d5a18f59a8d2a1a625a17f3fea0fe5eb8c896db3764f3185481bc22f91b4aaffcca25f26936857bc3a7c2539ea8ec3a952b7873033e038326e87ed3e1276fd140253fa08e9fc25fb2d9a98527fc22a2c9612fbeafdad446cbc7bcdbdcd780af2c16a"
			const direct = yield* run({ address: address(10), calldata: code(input) })
			expect(direct).toMatchObject({ success: true, gasUsed: 50_000n })
			expect(bytesToHex(direct.output)).toBe(
				"0x000000000000000000000000000000000000000000000000000000000000100073eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001",
			)
			// Copy the calldata to memory, call 0x0a with it and return the result flag.
			const forward = code(`365f5f375f5f365f5f600a5af1${RET}`)
			expect((yield* run({ bytecode: forward, address: target, calldata: code(input) })).output).toEqual(
				bigintToBytes32(1n),
			)
			// A claimed evaluation that differs in its last byte is wrong.
			const wrong = code(`${input.slice(0, 190)}00${input.slice(192)}`)
			expect((yield* run({ bytecode: forward, address: target, calldata: wrong })).output).toEqual(bigintToBytes32(0n))
		}),
	)

	it.effect("reads the block, and block hashes through the host", () =>
		Effect.gen(function* () {
			const block = {
				number: 300n,
				timestamp: 1n << 256n,
				gasLimit: 5n,
				baseFee: 6n,
				coinbase: address(0xcb),
				chainId: 2n ** 60n,
			}
			const read = (op: string) =>
				Effect.map(
					run(
						{ bytecode: code(op + RET), block, gasPrice: 8n },
						{ onBlockHash: (n) => Effect.succeed(bigintToBytes32(n)) },
					),
					(r) => bytesToBigint(r.output),
				)
			expect(yield* read("43")).toBe(300n)
			expect(yield* read("42")).toBe(0n)
			expect(yield* read("41")).toBe(0xcbn)
			expect(yield* read("45")).toBe(5n)
			expect(yield* read("48")).toBe(6n)
			expect(yield* read("46")).toBe(2n ** 60n)
			expect(yield* read("3a")).toBe(8n)
			expect(yield* read("4a")).toBe(1n)
			expect(yield* read("61012b40")).toBe(299n)
			expect(yield* read("602a40")).toBe(0n)
		}),
	)

	it.effect("runs again from recorded reads alone", () =>
		Effect.gen(function* () {
			const params = {
				bytecode: code(`5f5460b131015f55${call("b2")}604540015f54015f5500`),
				address: target,
				caller: sender,
				block: { number: 70n, timestamp: 0n, gasLimit: 0n, baseFee: 0n, coinbase: address(0), chainId: 1n },
			}
			const host = {
				...world({ [key(0xb1)]: { balance: 3n }, [key(0xb2)]: { code: code("5f5460015500") } }, 11n),
				onBlockHash: () => Effect.succeed(bigintToBytes32(21n)),
			}
			const original = yield* run(params, host)
			const { reads } = original
			if (!reads) throw new Error("No reads recorded")
			expect(original.success).toBe(true)
			expect({ ...(yield* run(params, hostFromReads(reads))), reads: undefined }).toEqual({
				...original,
				reads: undefined,
			})
			const missing = yield* Effect.flip(run({ ...params, address: address(0xcc) }, hostFromReads(reads)))
			expect(missing.message).toContain("did not read")
		}),
	)

	it.effect("fails with the host's own error or defect", () =>
		Effect.gen(function* () {
			const error = new WasmExecutionError({ message: "No storage" })
			const params = { bytecode: code("5f54"), address: target }
			expect(yield* Effect.flip(run(params, { onStorageRead: () => Effect.fail(error) }))).toBe(error)
			const exit = yield* Effect.exit(run(params, { onAccountRead: () => Effect.die("offline") }))
			expect(Exit.isFailure(exit) && [...Cause.defects(exit.cause)]).toEqual(["offline"])
		}),
	)

	it.effect("rejects a transfer the caller cannot fund, and lets code handle its own", () =>
		Effect.gen(function* () {
			const params = { address: target, caller: sender, value: bigintToBytes32(1n) }
			expect((yield* Effect.flip(run(params, world({})))).message).toContain("Insufficient balance")
			const inner = yield* run({ bytecode: code(`${call("b2", "6001")}${RET}`), address: target }, world({}))
			expect(inner).toMatchObject({ success: true, output: bigintToBytes32(0n) })
		}),
	)

	it.effect("falls back to Prague for a hardfork the node does not support", () =>
		Effect.gen(function* () {
			// MCOPY needs Cancun. CLZ arrives in Osaka.
			expect((yield* run({ bytecode: code("5f5f5f5e") }, {}, "berlin")).success).toBe(true)
			expect((yield* run({ bytecode: code("5f1e") }, {}, "osaka")).success).toBe(false)
			expect((yield* run({ bytecode: code("5f5f5f5e") }, {}, "shanghai")).success).toBe(false)
		}),
	)

	it.effect("rejects a malformed address", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(run({ address: new Uint8Array(19) }))
			expect(error.message).toBe("Expected a 20-byte address, got 19 bytes")
		}),
	)

	it.effect("traces nested frames and the steps before a halt", () =>
		Effect.gen(function* () {
			const evm = yield* EvmWasmService
			const host = world({ [key(0xb2)]: { code: code("600160020100") } })
			const nested = yield* evm.executeWithTrace({ bytecode: code(call("b2")), address: target }, host)
			expect(nested.structLogs.filter(({ depth }) => depth === 2).map(({ op }) => op)).toEqual([
				"PUSH1",
				"PUSH1",
				"ADD",
				"STOP",
			])

			// A call costs its fee plus the gas it forwards: what it asks for, or 63/64 of what is left.
			const costOf = (gas: string) =>
				evm
					.executeWithTrace({ bytecode: code(`5f5f5f5f60b2${gas}fa`), address: target, gas: 100_000n }, host)
					.pipe(Effect.map(({ structLogs }) => structLogs.find(({ op }) => op === "STATICCALL")))
			expect(yield* costOf("61ffff")).toMatchObject({ gasCost: 2_600n + 0xffffn })
			const capped = yield* costOf("5a")
			const left = (capped?.gas ?? 0n) - 2_600n
			expect(capped?.gasCost).toBe(2_600n + left - left / 64n)

			const halted = yield* evm.executeWithTrace({ bytecode: code("6001fe"), gas: 100n }, {})
			expect(halted).toMatchObject({ success: false, halt: "invalid opcode" })
			expect(halted.structLogs[0]).toMatchObject({ pc: 0, op: "PUSH1", gas: 100n, gasCost: 3n, depth: 1, stack: [] })
			expect((yield* evm.execute({ bytecode: code("00") })).success).toBe(true)
		}).pipe(Effect.provide(EvmLive())),
	)
})
