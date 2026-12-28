import { Effect } from "effect"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { AccessList } from "../evm/wasm.js"
import type { TevmNodeShape } from "../node/index.js"
import type { CallParams } from "./call.js"
import type { HandlerError, UnknownBlockError } from "./errors.js"
import { prepareTrial } from "./estimateGas.js"

/** Result of createAccessListHandler. */
export interface CreateAccessListResult {
	/** The requested entries and everything the code accessed, without accounts that start warm anyway. */
	readonly accessList: readonly { readonly address: string; readonly storageKeys: readonly string[] }[]
	/** Gas that the transaction uses when it carries the list. */
	readonly gasUsed: bigint
	/** Why the transaction failed. The list then covers the code up to the failure. */
	readonly error?: string
}

/**
 * Handler for eth_createAccessList.
 *
 * Warm entries change the gas that the code sees, which can lead it to other accounts. So the
 * transaction runs again with each longer list until a run accesses nothing new, as in Geth.
 *
 * @param node - The TevmNode facade.
 * @returns A function that takes params and returns the list and the gas used with it.
 */
export const createAccessListHandler =
	(node: TevmNodeShape) =>
	(params: CallParams): Effect.Effect<CreateAccessListResult, HandlerError | UnknownBlockError> =>
		Effect.gen(function* () {
			const { trial } = yield* prepareTrial(node, params)
			const found = new Map<string, Set<string>>()
			/** Add entries and report whether any was new. */
			const add = (entries: Iterable<readonly [address: string, slots: Iterable<string>]>) => {
				let grew = false
				for (const [address, slots] of entries) {
					const known = found.get(address) ?? new Set()
					grew ||= !found.has(address)
					for (const slot of slots) {
						grew ||= !known.has(slot)
						known.add(slot)
					}
					found.set(address, known)
				}
				return grew
			}
			add(
				(params.accessList ?? []).map(
					({ address, storageKeys }) => [bytesToHex(address), storageKeys.map(bytesToHex)] as const,
				),
			)

			for (;;) {
				const list = [...found].map(([address, slots]) => ({ address, storageKeys: [...slots] }))
				const accessList: AccessList = list.map(({ address, storageKeys }) => ({
					address: hexToBytes(address),
					storageKeys: storageKeys.map(hexToBytes),
				}))
				const { result, standard, minimum } = yield* trial({ accessList, recordAccess: true })
				if (add(result.accessed ?? [])) continue

				// EIP-3529 caps the refund at a fifth of the gas spent. The calldata floor applies after it.
				const spent = standard + result.gasUsed
				const refund = result.refund ?? 0n
				const net = spent - (refund < spent / 5n ? refund : spent / 5n)
				return {
					accessList: list,
					gasUsed: net < minimum ? minimum : net,
					...(result.success ? {} : { error: result.halt ?? "execution reverted" }),
				}
			}
		})
