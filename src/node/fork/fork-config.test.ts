import { describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { expect } from "vitest"
import { ForkRpcError } from "./errors.js"
import {
	ForkConfigFromRpc,
	ForkConfigService,
	ForkConfigStatic,
	fetchForkNonces,
	resolveForkConfig,
} from "./fork-config.js"
import { type HttpTransportApi, HttpTransportService } from "./http-transport.js"

// ---------------------------------------------------------------------------
// Mock transport helper
// ---------------------------------------------------------------------------

const mockTransport = (responses: Record<string, unknown>): HttpTransportApi => ({
	request: (method) =>
		Effect.gen(function* () {
			const result = responses[method]
			if (result === undefined) {
				return yield* Effect.fail(new ForkRpcError({ method, message: "not found" }))
			}
			return result
		}) as Effect.Effect<unknown, never>,
	batchRequest: (calls) =>
		Effect.succeed(calls.map((c) => responses[c.method])) as Effect.Effect<readonly unknown[], never>,
})

// ---------------------------------------------------------------------------
// ForkConfigStatic
// ---------------------------------------------------------------------------

describe("ForkConfigStatic", () => {
	it.effect("provides static config", () =>
		Effect.gen(function* () {
			const fc = yield* ForkConfigService
			expect(fc.config.chainId).toBe(1n)
			expect(fc.config.blockNumber).toBe(18_000_000n)
			expect(fc.url).toBe("http://localhost:8545")
		}).pipe(Effect.provide(ForkConfigStatic("http://localhost:8545", { chainId: 1n, blockNumber: 18_000_000n }))),
	)
})

// ---------------------------------------------------------------------------
// resolveForkConfig
// ---------------------------------------------------------------------------

describe("resolveForkConfig", () => {
	it.effect("resolves both chainId and blockNumber from batch", () =>
		Effect.gen(function* () {
			const transport = mockTransport({
				eth_chainId: "0x1",
				eth_blockNumber: "0x112a880",
			})
			const config = yield* resolveForkConfig(transport, { url: "http://localhost:8545" })
			expect(config.chainId).toBe(1n)
			expect(config.blockNumber).toBe(18_000_000n)
		}),
	)

	it.effect("resolves chainId only when blockNumber is provided", () =>
		Effect.gen(function* () {
			const transport = mockTransport({ eth_chainId: "0x5" })
			const config = yield* resolveForkConfig(transport, {
				url: "http://localhost:8545",
				blockNumber: 99n,
			})
			expect(config.chainId).toBe(5n)
			expect(config.blockNumber).toBe(99n)
		}),
	)

	it.effect("fails with ForkDataError on invalid hex", () =>
		Effect.gen(function* () {
			const transport = mockTransport({
				eth_chainId: "not-hex",
				eth_blockNumber: "0x1",
			})
			const error = yield* resolveForkConfig(transport, { url: "http://localhost:8545" }).pipe(Effect.flip)
			expect(error._tag).toBe("ForkDataError")
		}),
	)
})

// ---------------------------------------------------------------------------
// ForkConfigFromRpc (Layer)
// ---------------------------------------------------------------------------

describe("ForkConfigFromRpc", () => {
	it.effect("resolves config via HttpTransportService", () =>
		Effect.gen(function* () {
			const fc = yield* ForkConfigService
			expect(fc.config.chainId).toBe(1n)
			expect(fc.config.blockNumber).toBe(100n)
			expect(fc.url).toBe("http://mock:8545")
		}).pipe(
			Effect.provide(
				ForkConfigFromRpc({ url: "http://mock:8545" }).pipe(
					Layer.provide(
						Layer.succeed(HttpTransportService, {
							request: (method) =>
								Effect.succeed(method === "eth_chainId" ? "0x1" : "0x64") as Effect.Effect<unknown, never>,
							batchRequest: (calls) =>
								Effect.succeed(calls.map((c) => (c.method === "eth_chainId" ? "0x1" : "0x64"))) as Effect.Effect<
									readonly unknown[],
									never
								>,
						} satisfies HttpTransportApi),
					),
				),
			),
		),
	)
})

// ---------------------------------------------------------------------------
// Tag
// ---------------------------------------------------------------------------

describe("ForkConfigService — tag", () => {
	it("has correct tag key", () => {
		expect(ForkConfigService.key).toBe("ForkConfig")
	})
})

it.effect("rejects negative pinned and upstream fork heights", () =>
	Effect.gen(function* () {
		const transport = mockTransport({ eth_chainId: "0x1", eth_blockNumber: "-1" })
		const url = "http://localhost:8545"
		for (const options of [{ url, blockNumber: -1n }, { url }]) {
			const failure = yield* Effect.flip(resolveForkConfig(transport, options))
			expect(failure._tag).toBe("ForkDataError")
		}
	}),
)

// ---------------------------------------------------------------------------
// fetchForkNonces
// ---------------------------------------------------------------------------

describe("fetchForkNonces", () => {
	it.effect("reads every nonce at the fork block in one batch", () =>
		Effect.gen(function* () {
			const batches: unknown[] = []
			const transport: HttpTransportApi = {
				...mockTransport({}),
				batchRequest: (calls) => {
					batches.push(calls)
					return Effect.succeed(calls.map((_, i) => `0x${(i + 7).toString(16)}`))
				},
			}
			expect(yield* fetchForkNonces(transport, ["0xaa", "0xbb"], 255n)).toEqual([7n, 8n])
			expect(batches).toEqual([
				[
					{ method: "eth_getTransactionCount", params: ["0xaa", "0xff"] },
					{ method: "eth_getTransactionCount", params: ["0xbb", "0xff"] },
				],
			])
			// A node without accounts sends nothing, because an empty batch is an invalid request.
			expect(yield* fetchForkNonces(transport, [], 255n)).toEqual([])
			expect(batches).toHaveLength(1)
		}),
	)

	it.effect("fails when the upstream has no answer", () =>
		Effect.gen(function* () {
			const missing = yield* Effect.flip(fetchForkNonces(mockTransport({}), ["0xaa"], 1n))
			expect(missing).toMatchObject({ _tag: "ForkDataError" })
			const offline: HttpTransportApi = {
				...mockTransport({}),
				batchRequest: () => Effect.fail(new ForkRpcError({ method: "batch", message: "offline" })),
			}
			const failed = yield* Effect.flip(fetchForkNonces(offline, ["0xaa"], 1n))
			expect(failed.message).toBe("Failed to fetch account nonces: offline")
		}),
	)
})
