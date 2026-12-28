/**
 * Performance benchmark tests for the chop CLI.
 *
 * Each benchmark runs 10 iterations, takes the median, and asserts
 * the median is below a defined threshold. This guards against
 * regressions in startup time, encoding, hashing, EVM calls, and
 * package size.
 */

/// <reference types="node" />

import { execFile, execSync } from "node:child_process"
import { readdirSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { Effect, ManagedRuntime } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { abiDecodeHandler, abiEncodeHandler } from "../src/cli/commands/abi.js"
import { keccakHandler } from "../src/cli/commands/crypto.js"
import { bytesToHex } from "../src/evm/conversions.js"
import { callHandler } from "../src/handlers/call.js"
import { TevmNode, TevmNodeService } from "../src/node/index.js"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(__dirname, "..")

const ITERATIONS = 10

/** Run a function `n` times, collect wall-clock durations, and return the median in ms. */
const medianOf = async (n: number, fn: () => Promise<void> | void): Promise<number> => {
	const times: number[] = []
	for (let i = 0; i < n; i++) {
		const start = performance.now()
		await fn()
		times.push(performance.now() - start)
	}
	times.sort((a, b) => a - b)
	// biome-ignore lint/style/noNonNullAssertion: array length is always n > 0
	return times[Math.floor(times.length / 2)]!
}

/** Recursively compute the total size of a directory in bytes. */
const dirSize = (dir: string): number => {
	let total = 0
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name)
		if (entry.isDirectory()) {
			total += dirSize(full)
		} else {
			total += statSync(full).size
		}
	}
	return total
}

// ---------------------------------------------------------------------------
// 1. CLI startup time < 1500ms
// ---------------------------------------------------------------------------
// Note: The threshold is generous because `bun run <file.ts>` includes bun's
// own process startup plus TypeScript transpilation, and varies significantly
// by machine load. The budget catches real regressions (e.g. heavy top-level
// imports) while not flaking on normal subprocess/load variance.

describe("CLI startup time", () => {
	it("bun run bin/chop.ts --version completes in < 1500ms (median of 10)", async () => {
		// Warm up once so bun caches the transpilation
		execSync("bun run bin/chop.ts --version", {
			cwd: PROJECT_ROOT,
			stdio: "pipe",
		})

		const median = await medianOf(ITERATIONS, () => {
			execSync("bun run bin/chop.ts --version", {
				cwd: PROJECT_ROOT,
				stdio: "pipe",
			})
		})

		console.log(`  CLI startup median: ${median.toFixed(2)}ms`)
		expect(median).toBeLessThan(1500)
	}, 30_000)
})

// ---------------------------------------------------------------------------
// 2. ABI encode/decode < 10ms
// ---------------------------------------------------------------------------

describe("ABI encode/decode performance", () => {
	const SIG = "(address,uint256)"
	const VALUES = ["0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045", "1000000000000000000"] as const
	// Pre-computed encoded data for the decode path
	const ENCODED_DATA =
		"0x000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa960450000000000000000000000000000000000000000000000000de0b6b3a7640000"

	it("abiEncodeHandler completes in < 10ms (median of 10)", async () => {
		// Warm up
		await Effect.runPromise(abiEncodeHandler(SIG, VALUES, false))

		const median = await medianOf(ITERATIONS, async () => {
			await Effect.runPromise(abiEncodeHandler(SIG, VALUES, false))
		})

		console.log(`  ABI encode median: ${median.toFixed(2)}ms`)
		expect(median).toBeLessThan(10)
	})

	it("abiDecodeHandler completes in < 10ms (median of 10)", async () => {
		// Warm up
		await Effect.runPromise(abiDecodeHandler(SIG, ENCODED_DATA))

		const median = await medianOf(ITERATIONS, async () => {
			await Effect.runPromise(abiDecodeHandler(SIG, ENCODED_DATA))
		})

		console.log(`  ABI decode median: ${median.toFixed(2)}ms`)
		expect(median).toBeLessThan(10)
	})
})

// ---------------------------------------------------------------------------
// 3. Keccak hash < 1ms
// ---------------------------------------------------------------------------

describe("Keccak hash performance", () => {
	it("keccakHandler completes in < 1ms (median of 10)", async () => {
		// Warm up
		Effect.runSync(keccakHandler("transfer(address,uint256)"))

		const median = await medianOf(ITERATIONS, () => {
			Effect.runSync(keccakHandler("transfer(address,uint256)"))
		})

		console.log(`  Keccak hash median: ${median.toFixed(4)}ms`)
		expect(median).toBeLessThan(1)
	})
})

// ---------------------------------------------------------------------------
// 4. Local eth_call < 50ms
// ---------------------------------------------------------------------------

describe("Local eth_call performance", () => {
	it.each([
		["GAS and POP pairs", "5a50", 4n],
		["full-width EXP operations", `7f${"ff".repeat(32)}60030a50`, 1618n],
		["empty return data copies", "3d3d3d3e", 9n],
	] as const)("reads the remaining budget after 32 %s", async (name, code, cost) => {
		const runtime = ManagedRuntime.make(TevmNode.LocalTest())
		try {
			const gas = 100_000n
			const data = `0x${code.repeat(32)}5a5f5260205ff3`
			const run = () =>
				runtime.runPromise(
					Effect.gen(function* () {
						const node = yield* TevmNodeService
						return yield* callHandler(node)({ data, gas })
					}),
				)
			expect(BigInt(bytesToHex((await run()).output))).toBe(gas - 32n * cost - 2n)
			const median = await medianOf(ITERATIONS, async () => {
				await run()
			})
			console.log(`  32 ${name} median: ${median.toFixed(3)}ms`)
			expect(median).toBeLessThan(50)
		} finally {
			await runtime.dispose()
		}
	})

	it("tracks 32 growing memory accesses within the local call budget", async () => {
		const runtime = ManagedRuntime.make(TevmNode.LocalTest())
		try {
			// MSTORE at each successive word, checking MSIZE each time.
			const chunks = Array.from({ length: 32 }, (_, i) => `5f61${(32 * i).toString(16).padStart(4, "0")}525950`)
			const data = `0x${chunks.join("")}595f5260205ff3`
			const run = () =>
				runtime.runPromise(
					Effect.gen(function* () {
						const node = yield* TevmNodeService
						return yield* callHandler(node)({ data })
					}),
				)
			expect(bytesToHex((await run()).output)).toBe(`0x${"400".padStart(64, "0")}`)
			const median = await medianOf(ITERATIONS, async () => {
				await run()
			})
			console.log(`  32 memory expansions median: ${median.toFixed(3)}ms`)
			expect(median).toBeLessThan(50)
		} finally {
			await runtime.dispose()
		}
	})

	it("reads SELFBALANCE 32 times within the local call budget", async () => {
		const runtime = ManagedRuntime.make(TevmNode.LocalTest())
		try {
			// Keep the last of 32 reads and return the complete word.
			const data = `0x${"4750".repeat(31)}475f5260205ff3`
			const run = () =>
				runtime.runPromise(
					Effect.gen(function* () {
						const node = yield* TevmNodeService
						return yield* callHandler(node)({ data })
					}),
				)
			expect((await run()).output).toEqual(new Uint8Array(32))
			const median = await medianOf(ITERATIONS, async () => {
				await run()
			})
			console.log(`  32 SELFBALANCE reads median: ${median.toFixed(3)}ms`)
			expect(median).toBeLessThan(50)
		} finally {
			await runtime.dispose()
		}
	})

	it("round-trips 32 transient slots within the local call budget", async () => {
		const runtime = ManagedRuntime.make(TevmNode.LocalTest())
		try {
			const code: number[] = []
			for (let i = 0; i < 32; i++) code.push(0x60, i + 1, 0x60, i, 0x5d)
			for (let i = 0; i < 32; i++) code.push(0x60, i, 0x5c, 0x60, i, 0x53)
			code.push(0x60, 32, 0x5f, 0xf3)
			const data = bytesToHex(Uint8Array.from(code))
			const run = () =>
				runtime.runPromise(
					Effect.gen(function* () {
						const node = yield* TevmNodeService
						return yield* callHandler(node)({ data })
					}),
				)
			expect((await run()).output).toEqual(Uint8Array.from({ length: 32 }, (_, i) => i + 1))
			const median = await medianOf(ITERATIONS, async () => {
				await run()
			})
			console.log(`  32 transient slots median: ${median.toFixed(3)}ms`)
			expect(median).toBeLessThan(50)
		} finally {
			await runtime.dispose()
		}
	})

	it("callHandler via LocalTest completes in < 50ms (median of 10)", async () => {
		const runtime = ManagedRuntime.make(TevmNode.LocalTest())

		try {
			// Simple STOP bytecode — just starts the EVM and returns immediately
			const stopBytecode = bytesToHex(new Uint8Array([0x00]))

			// Warm up: initialize the node and run one call
			await runtime.runPromise(
				Effect.gen(function* () {
					const node = yield* TevmNodeService
					yield* callHandler(node)({ data: stopBytecode })
				}),
			)

			const median = await medianOf(ITERATIONS, async () => {
				await runtime.runPromise(
					Effect.gen(function* () {
						const node = yield* TevmNodeService
						yield* callHandler(node)({ data: stopBytecode })
					}),
				)
			})

			console.log(`  eth_call median: ${median.toFixed(2)}ms`)
			expect(median).toBeLessThan(50)
		} finally {
			await runtime.dispose()
		}
	})
})

// ---------------------------------------------------------------------------
// 5. npm package size < 5MB
// ---------------------------------------------------------------------------

describe("npm package size", () => {
	beforeAll(async () => {
		// Keep Vitest responsive during declaration generation on slower runners.
		await promisify(execFile)("bun", ["run", "build"], { cwd: PROJECT_ROOT })
	}, 180_000)

	it("dist/ directory is smaller than 5MB after build", () => {
		const distPath = join(PROJECT_ROOT, "dist")
		const totalBytes = dirSize(distPath)
		const totalMB = totalBytes / (1024 * 1024)

		console.log(`  dist/ size: ${totalMB.toFixed(2)}MB (${totalBytes} bytes)`)
		expect(totalMB).toBeLessThan(5)
	})
})
