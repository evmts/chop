/**
 * The two systems under test, both reached only through JSON-RPC over HTTP, as a user reaches them.
 *
 *  - `today`     the server that `chop node` starts, untouched.
 *  - `candidate` the same chop server, state, mining and receipts, with only `node.evm` replaced.
 */
import { Effect } from "effect"
import { startNodeServer } from "../../src/cli/commands/node.js"
import { WasmExecutionError } from "../../src/evm/errors.js"
import type { EvmWasmShape, ExecuteParams } from "../../src/evm/wasm.js"
import { TevmNode, TevmNodeService, type TevmNodeShape } from "../../src/node/index.js"
import { startRpcServer } from "../../src/rpc/server.js"
import { type Fault, type HostAccount, Machine, Unsupported, toBig, toBytes } from "./engine.js"

const candidateEngine = (node: TevmNodeShape, fault?: Fault): EvmWasmShape => {
	const run = (params: ExecuteParams) =>
		Effect.gen(function* () {
			const head = yield* node.blockchain.getHead().pipe(Effect.orDie)
			const machine = new Machine(
				{
					// ExecuteParams carries no block context, so both calls and transactions see the next block.
					number: head.number + 1n,
					timestamp: head.timestamp + 1n,
					gasLimit: head.gasLimit,
					baseFee: head.baseFeePerGas,
					chainId: node.chainId,
				},
				fault,
			)
			const steps = machine.execute({
				code: params.bytecode,
				address: toBig(params.address ?? new Uint8Array(20)),
				caller: toBig(params.caller ?? new Uint8Array(20)),
				value: toBig(params.value ?? new Uint8Array(0)),
				data: params.calldata ?? new Uint8Array(0),
				gas: Number(params.gas ?? 10_000_000n),
			})
			let reply: HostAccount | bigint = 0n
			for (;;) {
				const next = yield* Effect.try({
					try: () => steps.next(reply),
					catch: (cause) =>
						new WasmExecutionError({
							message: cause instanceof Unsupported ? `Unsupported ${cause.message}` : `Engine defect: ${cause}`,
							cause,
						}),
				})
				if (next.done) {
					const { success, halted, output, gasUsed, writes, logs } = next.value
					// Same contract as today's engine: an abnormal stop is an error, not an empty result.
					if (halted) return yield* Effect.fail(new WasmExecutionError({ message: `Execution stopped: ${halted}` }))
					return {
						success,
						output,
						gasUsed: BigInt(gasUsed),
						storageWrites: writes.map((w) => ({
							address: toBytes(w.address, 20),
							slot: toBytes(w.slot, 32),
							value: w.value,
						})),
						logs: logs.map((log) => ({
							address: toBytes(log.address, 20),
							topics: log.topics.map((topic) => toBytes(topic, 32)),
							data: log.data,
						})),
					}
				}
				const request = next.value
				const address = toBytes(request.address, 20)
				reply =
					request.kind === "account"
						? yield* node.hostAdapter.getAccount(address)
						: yield* node.hostAdapter.getStorage(address, toBytes(request.slot, 32))
			}
		})
	return {
		execute: run,
		executeAsync: run,
		executeWithTrace: () =>
			Effect.fail(new WasmExecutionError({ message: "Unsupported tracing (outside this experiment)" })),
	}
}

export type Target = "today" | "candidate" | Fault
export type Devnet = {
	readonly accounts: readonly string[]
	readonly rpc: (method: string, params?: readonly unknown[]) => Promise<{ result?: unknown; error?: string }>
	readonly close: () => Promise<void>
}

export const startDevnet = async (target: Target): Promise<Devnet> => {
	const started = await Effect.runPromise(
		target === "today"
			? startNodeServer({ port: 0 })
			: Effect.gen(function* () {
					const base = yield* Effect.provide(TevmNodeService, TevmNode.LocalTest({}))
					const evm = candidateEngine(base, target === "candidate" ? undefined : target)
					const node = { ...base, evm }
					const server = yield* startRpcServer({ port: 0 }, node)
					return { server, accounts: node.accounts, close: server.close }
				}),
	)
	const url = `http://127.0.0.1:${started.server.port}`
	let id = 0
	return {
		accounts: started.accounts.map((a) => a.address),
		rpc: async (method, params = []) => {
			const response = await fetch(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
			})
			const body = (await response.json()) as { result?: unknown; error?: { message: string } }
			return body.error ? { error: body.error.message } : { result: body.result }
		},
		close: () => Effect.runPromise(started.close()),
	}
}
