import { Effect } from "effect"
import * as fc from "fast-check"
import { expect, it, vi } from "vitest"
import { Keccak256 } from "voltaire-effect"
import { abiDecodeHandler, abiEncodeHandler, coerceArgValue } from "../src/cli/commands/abi.js"
import { computeAddressHandler, toCheckSumAddressHandler } from "../src/cli/commands/address.js"
import { fourByteHandler } from "../src/cli/commands/bytecode.js"
import { bigintToBytes32, bytesToBigint, bytesToHex, hexToBytes } from "../src/evm/conversions.js"

import { frameBalances } from "../src/evm/host-adapter.js"
import { EvmWasmService, EvmWasmTest } from "../src/evm/wasm.js"

const uint256 = fc.bigInt({ min: 0n, max: (1n << 256n) - 1n })

it("round-trips arbitrary binary data through hex", () => {
	fc.assert(
		fc.property(fc.uint8Array({ maxLength: 1024 }), (bytes) => {
			expect(hexToBytes(bytesToHex(bytes))).toEqual(bytes)
		}),
		{ numRuns: 500 },
	)
})

it("round-trips unsigned EVM words and preserves their byte width", () => {
	fc.assert(
		fc.property(uint256, (value) => {
			const bytes = bigintToBytes32(value)
			expect(bytes).toHaveLength(32)
			expect(bytesToBigint(bytes)).toBe(value)
		}),
		{ numRuns: 500 },
	)
})

it("round-trips typed calldata values including full-width uint256", async () => {
	const signature = "(uint256,bool,bytes)"
	await fc.assert(
		fc.asyncProperty(uint256, fc.boolean(), fc.uint8Array({ maxLength: 96 }), async (value, flag, bytes) => {
			const hex = bytesToHex(bytes)
			const encoded = await Effect.runPromise(abiEncodeHandler(signature, [String(value), String(flag), hex], false))
			const decoded = await Effect.runPromise(abiDecodeHandler(signature, encoded))
			expect(decoded).toEqual([String(value), String(flag), hex])
		}),
		{ numRuns: 150 },
	)
})

it("EIP-55 checksumming is idempotent and case-insensitive on input", async () => {
	await fc.assert(
		fc.asyncProperty(fc.uint8Array({ minLength: 20, maxLength: 20 }), async (rawBytes) => {
			const lower = bytesToHex(rawBytes)
			const upper = `0x${lower.slice(2).toUpperCase()}`
			const checksummed = await Effect.runPromise(
				toCheckSumAddressHandler(lower).pipe(Effect.provide(Keccak256.KeccakLive)),
			)
			const fromUpper = await Effect.runPromise(
				toCheckSumAddressHandler(upper).pipe(Effect.provide(Keccak256.KeccakLive)),
			)
			const twice = await Effect.runPromise(
				toCheckSumAddressHandler(checksummed).pipe(Effect.provide(Keccak256.KeccakLive)),
			)
			expect(checksummed.toLowerCase()).toBe(lower)
			expect(fromUpper).toBe(checksummed)
			expect(twice).toBe(checksummed)
		}),
		{ numRuns: 200 },
	)
})

it("CREATE address computation is deterministic and distinct across consecutive nonces", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 20, maxLength: 20 }),
			fc.bigInt({ min: 0n, max: 1_000_000n }),
			async (rawBytes, nonce) => {
				const deployer = bytesToHex(rawBytes)
				const addrA = await Effect.runPromise(
					computeAddressHandler(deployer, String(nonce)).pipe(Effect.provide(Keccak256.KeccakLive)),
				)
				const addrB = await Effect.runPromise(
					computeAddressHandler(deployer, String(nonce)).pipe(Effect.provide(Keccak256.KeccakLive)),
				)
				const nextAddr = await Effect.runPromise(
					computeAddressHandler(deployer, String(nonce + 1n)).pipe(Effect.provide(Keccak256.KeccakLive)),
				)
				expect(addrA).toBe(addrB)
				expect(addrA).toMatch(/^0x[0-9a-fA-F]{40}$/)
				expect(nextAddr).not.toBe(addrA)
			},
		),
		{ numRuns: 150 },
	)
})

it("preserves signed 256-bit integers in ragged ABI arrays", async () => {
	const integer = fc.bigInt({ min: -(1n << 255n), max: (1n << 255n) - 1n })
	await fc.assert(
		fc.asyncProperty(fc.array(fc.array(integer, { maxLength: 5 }), { maxLength: 5 }), async (rows) => {
			const raw = `[${rows.map((row) => `[${row.join(",")}]`).join(",")}]`
			const values = await Effect.runPromise(coerceArgValue("int256[][]", raw))
			expect(values).toEqual(rows)
		}),
		{ numRuns: 250 },
	)
})

it("matches padded calldata words and logical shifts in both execution modes", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ maxLength: 96 }),
			fc.integer({ min: 0, max: 128 }),
			fc.integer({ min: 0, max: 511 }),
			async (calldata, offset, shift) => {
				const bytecode = Uint8Array.of(
					0x60,
					offset,
					0x35,
					0x61,
					shift >> 8,
					shift & 255,
					0x1c,
					0x5f,
					0x52,
					0x60,
					32,
					0x5f,
					0xf3,
				)
				const input = Buffer.from(calldata.slice(offset, offset + 32))
					.toString("hex")
					.padEnd(64, "0")
				const expected = (BigInt(`0x${input}`) >> BigInt(shift)).toString(16).padStart(64, "0")
				const [plain, traced] = await Effect.runPromise(
					Effect.gen(function* () {
						const evm = yield* EvmWasmService
						const params = { bytecode, calldata }
						return [yield* evm.execute(params), yield* evm.executeWithTrace(params, {})] as const
					}).pipe(Effect.provide(EvmWasmTest)),
				)
				expect(Buffer.from(plain.output).toString("hex")).toBe(expected)
				expect(traced.output).toEqual(plain.output)
				expect(traced.gasUsed).toBe(plain.gasUsed)
			},
		),
		{ numRuns: 256 },
	)
})

it("places top-level addresses into zero-extended words without swapping caller and target", async () => {
	const addressBytes = fc.uint8Array({ minLength: 20, maxLength: 20 })
	await fc.assert(
		fc.asyncProperty(addressBytes, addressBytes, async (address, caller) => {
			// Store ADDRESS, ORIGIN and CALLER at offsets 0, 32 and 64, then return 96 bytes.
			const bytecode = Uint8Array.from(Buffer.from("305f52326020523360405260605ff3", "hex"))
			const expected = new Uint8Array(96)
			expected.set(address, 12)
			expected.set(caller, 44)
			expected.set(caller, 76)
			await Effect.runPromise(
				Effect.gen(function* () {
					const evm = yield* EvmWasmService
					const params = { bytecode, address, caller }
					const plain = yield* evm.execute(params)
					const traced = yield* evm.executeWithTrace(params, {})
					expect(plain.output).toEqual(expected)
					expect(traced.output).toEqual(expected)
					expect(traced.gasUsed).toBe(plain.gasUsed)
				}).pipe(Effect.provide(EvmWasmTest)),
			)
		}),
		{ numRuns: 256 },
	)
})

it("copies arbitrary calldata windows and reports the same gas in the trace", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ maxLength: 128 }),
			fc.integer({ min: 0, max: 150 }),
			fc.integer({ min: 0, max: 96 }),
			fc.integer({ min: 0, max: 120 }),
			async (calldata, start, dest, size) => {
				const bytecode = Uint8Array.of(0x60, size, 0x60, start, 0x60, dest, 0x37, 0x60, dest + size, 0x5f, 0xf3)
				const params = { bytecode, calldata }
				const expected = Uint8Array.from({ length: dest + size }, (_, i) =>
					i < dest ? 0 : (calldata[start + i - dest] ?? 0),
				)
				const [actual, traced] = await Effect.runPromise(
					Effect.gen(function* () {
						const evm = yield* EvmWasmService
						return [yield* evm.execute(params), yield* evm.executeWithTrace(params, {})] as const
					}).pipe(Effect.provide(EvmWasmTest)),
				)
				expect(actual.output).toEqual(expected)
				expect(traced.output).toEqual(expected)
				expect(traced.gasUsed).toBe(actual.gasUsed)
				const newWords = size === 0 ? 0 : Math.ceil((dest + size) / 32)
				expect(traced.structLogs[3]?.gasCost).toBe(BigInt(3 + 3 * Math.ceil(size / 32) + 3 * newWords))
			},
		),
		{ seed: 122539, numRuns: 512 },
	)
})

it("reconstructs signed dividends from the EVM quotient and remainder", async () => {
	await fc.assert(
		fc.asyncProperty(uint256, uint256, async (a, b) => {
			const operands = [0x7f, ...bigintToBytes32(b), 0x7f, ...bigintToBytes32(a)]
			const bytecode = Uint8Array.of(
				...operands,
				0x05,
				0x5f,
				0x52,
				...operands,
				0x07,
				0x60,
				32,
				0x52,
				0x60,
				64,
				0x5f,
				0xf3,
			)
			const { output } = await Effect.runPromise(
				Effect.gen(function* () {
					const evm = yield* EvmWasmService
					return yield* evm.execute({ bytecode })
				}).pipe(Effect.provide(EvmWasmTest)),
			)
			const signed = (x: bigint) => (x >= 1n << 255n ? x - (1n << 256n) : x)
			const abs = (x: bigint) => (x < 0n ? -x : x)
			const q = signed(bytesToBigint(output.slice(0, 32)))
			const r = signed(bytesToBigint(output.slice(32)))
			if (b === 0n) {
				expect([q, r]).toEqual([0n, 0n])
			} else {
				expect(BigInt.asUintN(256, q * signed(b) + r)).toBe(a)
				expect(abs(r)).toBeLessThan(abs(signed(b)))
				expect(r === 0n || r < 0n === signed(a) < 0n).toBe(true)
			}
		}),
		{ seed: 122540, numRuns: 512 },
	)
})

it("copies overlapping memory from the original bytes", async () => {
	const byte = fc.integer({ min: 0, max: 63 })
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 128, maxLength: 128 }),
			byte,
			byte,
			fc.integer({ min: 0, max: 65 }),
			async (calldata, src, dest, size) => {
				const expected = calldata.slice()
				for (let i = 0; i < size; i++) expected[dest + i] = calldata[src + i] ?? 0
				const bytecode = Uint8Array.of(
					0x36,
					0x5f,
					0x5f,
					0x37,
					0x60,
					size,
					0x60,
					src,
					0x60,
					dest,
					0x5e,
					0x36,
					0x5f,
					0xf3,
				)
				const result = await Effect.runPromise(
					Effect.gen(function* () {
						const evm = yield* EvmWasmService
						return yield* evm.executeWithTrace({ bytecode, calldata }, {})
					}).pipe(Effect.provide(EvmWasmTest)),
				)
				expect(result.output).toEqual(expected)
				expect(result.structLogs[7]?.gasCost).toBe(BigInt(3 + 3 * Math.ceil(size / 32)))
			},
		),
		{ seed: 122543, numRuns: 512 },
	)
})

it("extracts and sign-extends fields from either end of generated words", async () => {
	await fc.assert(
		fc.asyncProperty(uint256, fc.integer({ min: 0, max: 31 }), async (value, index) => {
			const packed = bigintToBytes32(value)
			// Read the selected byte from the left, then sign-extend from the same byte on the right.
			const bytecode = Uint8Array.of(
				0x7f,
				...packed,
				0x60,
				index,
				0x1a,
				0x5f,
				0x52,
				0x7f,
				...packed,
				0x60,
				31 - index,
				0x0b,
				0x60,
				32,
				0x52,
				0x60,
				64,
				0x5f,
				0xf3,
			)
			const got = await Effect.runPromise(
				Effect.gen(function* () {
					const evm = yield* EvmWasmService
					return yield* evm.execute({ bytecode })
				}).pipe(Effect.provide(EvmWasmTest)),
			)
			const selected = packed[index] ?? 0
			const expected = new Uint8Array(64)
			expected[31] = selected
			expected.fill(selected >= 128 ? 255 : 0, 32, 32 + index)
			expected.set(packed.subarray(index), 32 + index)
			expect(got.output).toEqual(expected)
		}),
		{ seed: 122545, numRuns: 512 },
	)
})

it("shifts packed signed and unsigned values with a full-width shift operand", async () => {
	await fc.assert(
		fc.asyncProperty(uint256, fc.oneof(fc.bigInt({ min: 0n, max: 256n }), uint256), async (value, shift) => {
			const args = [0x7f, ...bigintToBytes32(value), 0x7f, ...bigintToBytes32(shift)]
			const bytecode = Uint8Array.of(...args, 0x1b, 0x5f, 0x52, ...args, 0x1d, 0x60, 32, 0x52, 0x60, 64, 0x5f, 0xf3)
			const got = await Effect.runPromise(
				Effect.gen(function* () {
					const evm = yield* EvmWasmService
					return yield* evm.execute({ bytecode })
				}).pipe(Effect.provide(EvmWasmTest)),
			)
			const width = 2n ** 256n
			const signed = value >= width / 2n ? value - width : value
			const scale = shift >= 256n ? width : 2n ** shift
			const floor = signed < 0n ? (signed - scale + 1n) / scale : signed / scale
			expect(bytesToBigint(got.output.subarray(0, 32))).toBe((value * scale) % width)
			expect(bytesToBigint(got.output.subarray(32))).toBe((floor + width) % width)
		}),
		{ seed: 122546, numRuns: 512 },
	)
})

it("resolves the latest transient write without leaking into the next call", async () => {
	const push = (value: bigint) => [0x7f, ...bigintToBytes32(value)]
	await fc.assert(
		fc.asyncProperty(
			uint256,
			uint256,
			uint256,
			uint256,
			fc.boolean(),
			fc.boolean(),
			async (a, b, x, y, repeat, clear) => {
				const key = repeat ? a : b
				const last = clear ? 0n : y
				const read = [...push(a), 0x5c, 0x5f, 0x52, ...push(key), 0x5c, 0x60, 32, 0x52, 0x60, 64, 0x5f, 0xf3]
				const code = [...push(x), ...push(a), 0x5d, ...push(last), ...push(key), 0x5d, ...read]
				const [result, fresh] = await Effect.runPromise(
					Effect.gen(function* () {
						const evm = yield* EvmWasmService
						const result = yield* evm.execute({ bytecode: Uint8Array.from(code) })
						const fresh = yield* evm.execute({ bytecode: Uint8Array.from(read) })
						return [result, fresh] as const
					}).pipe(Effect.provide(EvmWasmTest)),
				)
				expect(bytesToBigint(result.output.slice(0, 32))).toBe(key === a ? last : x)
				expect(bytesToBigint(result.output.slice(32))).toBe(last)
				expect(fresh.output).toEqual(new Uint8Array(64))
				expect(result.storageWrites).toBeUndefined()
			},
		),
		{ seed: 122557, numRuns: 1024 },
	)
})

it("matches SELFBALANCE and ADDRESS BALANCE after accounting for value and gas", async () => {
	const amount = fc.bigInt({ min: 0n, max: (1n << 254n) - 1n })
	// Return both reads from one invocation. Neither read may apply the transfer again.
	const bytecode = hexToBytes("0x475f52303160205260405ff3")
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 20, maxLength: 20 }),
			amount,
			amount,
			amount,
			fc.boolean(),
			async (address, start, value, gas, self) => {
				const caller = address.slice()
				if (!self) caller[0] = (caller[0] ?? 0) ^ 1
				const prior = self ? start + value + gas : start
				const expected = self ? prior - gas : prior + value
				const params = { bytecode, caller, address, value: bigintToBytes32(value) }
				const host = frameBalances(
					{
						onBalanceRead: (key) => {
							expect(key).toEqual(address)
							return Effect.succeed(bigintToBytes32(prior))
						},
					},
					params,
					gas,
				)
				const result = await Effect.runPromise(
					Effect.gen(function* () {
						const evm = yield* EvmWasmService
						return yield* evm.executeAsync(params, host)
					}).pipe(Effect.provide(EvmWasmTest)),
				)
				expect(result.success).toBe(true)
				expect(result.output.length).toBe(64)
				expect(bytesToBigint(result.output.subarray(0, 32))).toBe(expected)
				expect(bytesToBigint(result.output.subarray(32))).toBe(expected)
			},
		),
		{ seed: 122559, numRuns: 512 },
	)
})

it("reports byte positions and active memory across mixed reads, writes and moves", async () => {
	const position = fc.integer({ min: 0, max: 4032 })
	const count = fc.integer({ min: 0, max: 64 })
	const push = (n: number) => [0x61, n >> 8, n & 255]
	const access = fc.oneof(
		position.map((at) => ({ code: [...push(at), 0x51, 0x50], last: at + 31 })),
		position.map((at) => ({ code: [0x5f, ...push(at), 0x52], last: at + 31 })),
		position.map((at) => ({ code: [0x5f, ...push(at), 0x53], last: at })),
		fc.tuple(count, position, position).map(([n, src, dst]) => ({
			code: [...push(n), ...push(src), ...push(dst), 0x5e],
			last: n === 0 ? -1 : Math.max(src, dst) + n - 1,
		})),
		fc.tuple(count, position).map(([n, at]) => ({
			code: [...push(n), ...push(at), 0xa0],
			last: n === 0 ? -1 : at + n - 1,
		})),
	)
	await fc.assert(
		fc.asyncProperty(fc.array(access, { maxLength: 24 }), async (operations) => {
			const code = operations.flatMap((op) => op.code)
			const last = Math.max(-1, ...operations.map((op) => op.last))
			const words = 1 + Math.floor(last / 32)
			const pc = code.length
			// Read both values before the two output stores touch memory.
			code.push(0x58, 0x59, 0x5f, 0x52, 0x60, 32, 0x52, 0x60, 64, 0x5f, 0xf3)
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const evm = yield* EvmWasmService
					return yield* evm.execute({ bytecode: Uint8Array.from(code) })
				}).pipe(Effect.provide(EvmWasmTest)),
			)
			expect(result.success).toBe(true)
			expect(result.output).toHaveLength(64)
			expect(bytesToBigint(result.output.subarray(0, 32))).toBe(BigInt(words * 32))
			expect(bytesToBigint(result.output.subarray(32))).toBe(BigInt(pc))
		}),
		{ seed: 122561, numRuns: 512 },
	)
})

it("charges only the largest memory extent across a sequence of loads", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 65535 }), { minLength: 1, maxLength: 24 }), async (offsets) => {
			// PUSH2, MLOAD, POP cost eight gas before expansion.
			const bytecode = Uint8Array.from(offsets.flatMap((n) => [0x61, n >> 8, n & 255, 0x51, 0x50]))
			const words = Math.ceil((Math.max(...offsets) + 32) / 32)
			const expected = BigInt(8 * offsets.length + 3 * words + Math.floor(words ** 2 / 512))
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const evm = yield* EvmWasmService
					return yield* evm.executeWithTrace({ bytecode, gas: expected }, {})
				}).pipe(Effect.provide(EvmWasmTest)),
			)
			expect(result.gasUsed).toBe(expected)
			expect(result.structLogs.reduce((sum, step) => sum + step.gasCost, 0n)).toBe(expected)
		}),
		{ seed: 122562, numRuns: 512 },
	)
})

it("conserves frame gas across repeated GAS and memory growth", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.bigInt({ min: 1_000_000n, max: (1n << 64n) - 1n }),
			fc.array(fc.integer({ min: 0, max: 4095 }), { minLength: 1, maxLength: 12 }),
			async (gas, offsets) => {
				// PUSH0, PUSH2, MSTORE8, GAS, POP.
				const bytecode = Uint8Array.from(offsets.flatMap((n) => [0x5f, 0x61, n >> 8, n & 255, 0x53, 0x5a, 0x50]))
				const result = await Effect.runPromise(
					Effect.gen(function* () {
						const evm = yield* EvmWasmService
						return yield* evm.executeWithTrace({ bytecode, gas }, {})
					}).pipe(Effect.provide(EvmWasmTest)),
				)
				let words = 0
				for (const [i, offset] of offsets.entries()) {
					words = Math.max(words, Math.floor(offset / 32) + 1)
					const remaining = gas - BigInt(12 * i + 10 + 3 * words + Math.floor(words ** 2 / 512))
					const pop = result.structLogs[5 * i + 4]
					expect(pop?.gas).toBe(remaining)
					expect(pop?.stack).toEqual([remaining.toString(16).padStart(64, "0")])
				}
				expect(result.gasUsed).toBe(BigInt(12 * offsets.length + 3 * words + Math.floor(words ** 2 / 512)))
			},
		),
		{ seed: 122563, numRuns: 512 },
	)
})

it("accepts only the empty source range for initial RETURNDATACOPY", async () => {
	const uint256 = fc.bigInt({ min: 0n, max: (1n << 256n) - 1n })
	const boundary = fc.oneof(fc.constant(0n), uint256)
	await fc.assert(
		fc.asyncProperty(boundary, boundary, uint256, async (size, source, dest) => {
			const bytecode = Uint8Array.of(
				0x7f,
				...bigintToBytes32(size),
				0x7f,
				...bigintToBytes32(source),
				0x7f,
				...bigintToBytes32(dest),
				0x3e,
			)
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const evm = yield* EvmWasmService
					return yield* Effect.either(evm.execute({ bytecode, gas: 12n }))
				}).pipe(Effect.provide(EvmWasmTest)),
			)
			expect(result._tag).toBe(source + size === 0n ? "Right" : "Left")
			if (result._tag === "Right") expect(result.right.gasUsed).toBe(12n)
			else expect(result.left.message).toBe("RETURNDATACOPY: return data out of bounds")
		}),
		{ seed: 122564, numRuns: 512 },
	)
})

it("matches EXP with direct powers and charges only for significant bytes", async () => {
	const uint256 = fc.bigInt({ min: 0n, max: (1n << 256n) - 1n })
	await fc.assert(
		fc.asyncProperty(uint256, fc.bigInt({ min: 0n, max: 512n }), async (base, exponent) => {
			const bytecode = Uint8Array.of(
				0x7f,
				...bigintToBytes32(exponent),
				0x7f,
				...bigintToBytes32(base),
				0x0a,
				0x5f,
				0x52,
				0x60,
				0x20,
				0x5f,
				0xf3,
			)
			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const evm = yield* EvmWasmService
					return yield* evm.execute({ bytecode })
				}).pipe(Effect.provide(EvmWasmTest)),
			)
			expect(result.output).toEqual(bigintToBytes32(BigInt.asUintN(256, base ** exponent)))
			expect(result.gasUsed).toBe(29n + (exponent === 0n ? 0n : exponent < 256n ? 50n : 100n))
		}),
		{ seed: 122565, numRuns: 512 },
	)
})

it("preserves ordered signature names or rejects the whole malformed response", async () => {
	const selector = "0x12345678"
	const name = fc.string({ maxLength: 60 }).filter((value) => value.trim().length > 0)
	const invalid = fc.oneof(fc.integer(), fc.boolean(), fc.constantFrom(null, "", "  ", {}, []))
	try {
		await fc.assert(
			fc.asyncProperty(fc.array(name), fc.option(invalid, { nil: undefined }), fc.nat(), async (names, bad, at) => {
				const matches: { name: unknown }[] = names.map((value) => ({ name: value }))
				if (bad !== undefined) matches.splice(at % (names.length + 1), 0, { name: bad })
				vi.stubGlobal("fetch", async () => ({
					ok: true,
					json: async () => ({ ok: true, result: { function: { [selector]: matches } } }),
				}))
				const outcome = await Effect.runPromise(Effect.either(fourByteHandler(selector)))
				if (bad === undefined) expect(outcome).toMatchObject({ _tag: "Right", right: names })
				else expect(outcome).toMatchObject({ _tag: "Left", left: { _tag: "SelectorLookupError", selector } })
			}),
			{ seed: 122566, numRuns: 512 },
		)
	} finally {
		vi.unstubAllGlobals()
	}
})
