import { Effect, Ref } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import { WasmExecutionError } from "../evm/errors.js"
import type { BlockContext, HostCallbacks } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { type BlockHeader, nextHeader } from "../node/mining.js"
import { type Authorization, delegate, delegatedHost, NO_DELEGATIONS } from "./authorizations.js"
import { HandlerError } from "./errors.js"
import { configuredBlockOptions } from "./mine.js"
import { type BlockOverrides, overriddenCallbacks, type StateOverrides } from "./overrides.js"
import { type BlockRef, stateAt } from "./stateAt.js"

/** Values that code running in the block described by `header` can read. */
export const contextFor = (node: TevmNodeShape, header: BlockHeader): Effect.Effect<BlockContext> =>
	Effect.map(Ref.get(node.nodeConfig.chainId), (chainId) => ({
		number: header.number,
		timestamp: header.timestamp,
		gasLimit: header.gasLimit,
		baseFee: header.baseFeePerGas,
		coinbase: header.coinbase === undefined ? new Uint8Array(20) : hexToBytes(header.coinbase),
		chainId,
	}))

const getHead = (node: TevmNodeShape) => node.blockchain.getHead().pipe(Effect.orDie)

/** Context of the block that would include a transaction sent now. */
export const pendingContext = (node: TevmNodeShape): Effect.Effect<BlockContext> =>
	Effect.gen(function* () {
		return yield* contextFor(node, nextHeader(yield* getHead(node), yield* configuredBlockOptions(node)))
	})

/** Where a simulation runs, and what it changes there first. */
export interface SimulationTarget {
	/** Block whose final state the code reads. Defaults to the current state. */
	readonly block?: BlockRef
	readonly stateOverrides?: StateOverrides
	readonly blockOverrides?: BlockOverrides
	/** Sender, whose own authorizations use the nonce after the transaction's. */
	readonly from?: string
	/** Delegations to put in place first (EIP-7702). */
	readonly authorizationList?: readonly Authorization[]
}

const failed = Effect.mapError((cause: WasmExecutionError) => new HandlerError({ message: cause.message, cause }))

/** Resolve the header values and state that a simulation reads. */
export const simulationTarget = (node: TevmNodeShape, target: SimulationTarget) =>
	Effect.gen(function* () {
		const { state, block, pending } = yield* stateAt(node, target.block)
		const context = pending ? yield* pendingContext(node) : yield* contextFor(node, block)
		const host = executionCallbacks(node, overriddenCallbacks(state, target.stateOverrides))
		const { authorizationList: list, from: sender = `0x${"0".repeat(40)}` } = target
		const delegations = list
			? yield* delegate(host, { list, chainId: context.chainId, sender }).pipe(failed)
			: NO_DELEGATIONS
		return {
			block: { ...context, ...target.blockOverrides } satisfies BlockContext,
			host: delegatedHost(host, delegations),
			delegations,
		}
	})

/** Node callbacks, including block hashes. A fork stores no headers from before its starting block. */
export const executionCallbacks = (
	node: TevmNodeShape,
	state: HostCallbacks = node.hostAdapter.hostCallbacks,
): HostCallbacks => ({
	...state,
	onBlockHash: (number) =>
		node.blockchain.getBlockByNumber(number).pipe(
			Effect.map((block) => hexToBytes(block.hash)),
			Effect.mapError(
				(cause) => new WasmExecutionError({ message: `BLOCKHASH: block ${number} is not stored locally`, cause }),
			),
		),
})
