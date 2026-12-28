import { Effect } from "effect"
import type { Block } from "../blockchain/block-store.js"
import type { StateReader } from "../evm/host-adapter.js"
import type { TevmNodeShape } from "../node/index.js"
import { UnknownBlockError } from "./errors.js"

/** A tag, a hex number, or an EIP-1898 object that names a block by number or hash. */
export type BlockRef = string | { readonly blockNumber: string } | { readonly blockHash: string }

export interface StateAt {
	readonly state: StateReader
	/** Block the state belongs to. Pending state builds on the latest block. */
	readonly block: Block
	readonly pending: boolean
}

const unknown = (message: string) => Effect.fail(new UnknownBlockError({ message }))

const findBlock = (node: TevmNodeShape, ref: BlockRef, head: Block): Effect.Effect<Block, UnknownBlockError> => {
	if (typeof ref === "object" && "blockHash" in ref) {
		return node.blockchain
			.getBlock(ref.blockHash)
			.pipe(Effect.catchTag("BlockNotFoundError", () => unknown(`Block ${ref.blockHash} not found`)))
	}
	const tag = typeof ref === "object" ? ref.blockNumber : ref
	// Local blocks are immediately safe and final.
	if (["latest", "pending", "safe", "finalized"].includes(tag)) return Effect.succeed(head)
	if (tag !== "earliest" && !/^0x[0-9a-fA-F]+$/.test(tag)) return unknown(`Invalid block: ${tag}`)
	const first = node.forkBlockNumber ?? 0n
	const number = tag === "earliest" ? first : BigInt(tag)
	return node.blockchain
		.getBlockByNumber(number)
		.pipe(
			Effect.catchTag("BlockNotFoundError", () =>
				unknown(`State at block ${number} is not available. This node has blocks ${first} to ${head.number}`),
			),
		)
}

/**
 * Find the state after a block. Without a reference this is the current state, which also holds
 * changes from pending transactions and from methods such as anvil_setBalance.
 */
export const stateAt = (node: TevmNodeShape, ref: BlockRef = "latest"): Effect.Effect<StateAt, UnknownBlockError> =>
	Effect.gen(function* () {
		const head = yield* node.blockchain.getHead().pipe(Effect.orDie)
		const block = yield* findBlock(node, ref, head)
		if (block.number >= head.number) return { state: node.hostAdapter, block, pending: ref === "pending" }
		const next = yield* node.blockchain.getBlockByNumber(block.number + 1n).pipe(Effect.orDie)
		// Only a block stored directly in the chain, and not mined, lacks a mark.
		if (next.parentState === undefined) return yield* unknown(`State at block ${block.number} was not recorded`)
		return { state: yield* node.hostAdapter.at(next.parentState), block, pending: false }
	})
