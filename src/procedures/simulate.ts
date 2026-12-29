import { Effect } from "effect"
import { bytesToHex } from "../evm/conversions.js"
import { type SimulatedCall, simulateHandler } from "../handlers/simulate.js"
import type { TevmNodeShape } from "../node/index.js"
import { InvalidParamsError, RpcErrorCode, revertMessage, wrapErrors } from "./errors.js"
import { bigintToHex, type Procedure, transactionParams } from "./eth.js"
import { serializeBlock, serializeLog } from "./helpers.js"
import { blockParam, overrideParams } from "./simulation-params.js"

const ZERO_ADDRESS = `0x${"00".repeat(20)}`

/** Code of a call that failed for another reason than REVERT. */
const VM_ERROR = -32015

const invalid = (message: string) => Effect.fail(new InvalidParamsError({ message }))

const flag = (options: Record<string, unknown>, name: string): Effect.Effect<boolean, InvalidParamsError> => {
	const value = options[name] ?? false
	return typeof value === "boolean" ? Effect.succeed(value) : invalid(`${name} must be true or false`)
}

const serializeCall = ({ success, output, gasUsed, logs, halt }: SimulatedCall) => {
	const data = bytesToHex(output)
	return {
		returnData: data,
		logs: logs.map(serializeLog),
		gasUsed: bigintToHex(gasUsed),
		status: success ? "0x1" : "0x0",
		...(success
			? {}
			: {
					error: halt
						? { code: VM_ERROR, message: halt }
						: { code: RpcErrorCode.EXECUTION_REVERTED, message: revertMessage(data), data },
				}),
	}
}

/** eth_simulateV1 → blocks, each with the results of its calls. */
export const ethSimulateV1 =
	(node: TevmNodeShape): Procedure =>
	([payload, block]) =>
		wrapErrors(
			Effect.gen(function* () {
				const options = (payload ?? {}) as Record<string, unknown>
				const list = options.blockStateCalls
				if (!Array.isArray(list)) return yield* invalid("blockStateCalls must be a list of blocks")
				const blocks = yield* Effect.forEach(list as unknown[], (item) =>
					Effect.gen(function* () {
						const { stateOverrides, blockOverrides, calls = [] } = (item ?? {}) as Record<string, unknown>
						if (!Array.isArray(calls)) return yield* invalid("calls must be a list")
						return {
							...(yield* overrideParams(stateOverrides, blockOverrides)),
							calls: yield* Effect.forEach(calls as Record<string, unknown>[], (call) =>
								transactionParams(node, { ...call, from: call?.from ?? ZERO_ADDRESS }),
							),
						}
					}),
				)
				const full = yield* flag(options, "returnFullTransactions")
				const results = yield* simulateHandler(node)({
					blocks,
					...(yield* blockParam(block)),
					traceTransfers: yield* flag(options, "traceTransfers"),
					validation: yield* flag(options, "validation"),
				})
				return results.map((result) => ({
					...serializeBlock(result.block, full, result.transactions),
					calls: result.calls.map(serializeCall),
				}))
			}),
		)
