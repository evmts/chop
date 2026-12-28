import { Effect, Ref } from "effect"
import { hexToBytes } from "../evm/conversions.js"
import { WasmExecutionError } from "../evm/errors.js"
import type { BlockContext, HostCallbacks } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import { type BlockHeader, nextHeader } from "../node/mining.js"
import { configuredBlockOptions } from "./mine.js"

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

/** Context of the latest block, for calls that read current state. */
export const latestContext = (node: TevmNodeShape): Effect.Effect<BlockContext> =>
	Effect.flatMap(getHead(node), (head) => contextFor(node, head))

/** Context of the block that would include a transaction sent now. */
export const pendingContext = (node: TevmNodeShape): Effect.Effect<BlockContext> =>
	Effect.gen(function* () {
		return yield* contextFor(node, nextHeader(yield* getHead(node), yield* configuredBlockOptions(node)))
	})

/** Node callbacks, including block hashes. A fork stores no headers from before its starting block. */
export const executionCallbacks = (node: TevmNodeShape): HostCallbacks => ({
	...node.hostAdapter.hostCallbacks,
	onBlockHash: (number) =>
		node.blockchain.getBlockByNumber(number).pipe(
			Effect.map((block) => hexToBytes(block.hash)),
			Effect.mapError(
				(cause) => new WasmExecutionError({ message: `BLOCKHASH: block ${number} is not stored locally`, cause }),
			),
		),
})
