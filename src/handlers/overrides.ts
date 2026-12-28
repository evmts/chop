import { Effect } from "effect"
import { bigintToBytes32, bytesToHex } from "../evm/conversions.js"
import type { StateReader } from "../evm/host-adapter.js"
import type { BlockContext, HostCallbacks } from "../evm/wasm.js"

/** Values that replace those of one account while a simulation runs. */
export interface AccountOverride {
	readonly balance?: bigint
	readonly nonce?: bigint
	readonly code?: Uint8Array
	/** Slots by 32-byte 0x key. */
	readonly slots?: ReadonlyMap<string, bigint>
	/** Every slot missing from `slots` reads as zero instead of its stored value. */
	readonly replaceStorage?: boolean
}

/** Overrides by lowercase address. */
export type StateOverrides = ReadonlyMap<string, AccountOverride>

/** Header values that replace those of the simulated block. */
export type BlockOverrides = Partial<Omit<BlockContext, "chainId">>

/** Read state through the overrides. Nothing is stored. */
export const overriddenCallbacks = ({ hostCallbacks, getAccount }: StateReader, overrides?: StateOverrides) =>
	overrides === undefined || overrides.size === 0
		? hostCallbacks
		: ({
				...hostCallbacks,
				onAccountRead: (address) =>
					Effect.map(getAccount(address), (account) => {
						const { balance, nonce, code } = overrides.get(bytesToHex(address)) ?? {}
						return {
							balance: balance ?? account.balance,
							nonce: nonce ?? account.nonce,
							code: code ?? account.code,
						}
					}),
				onStorageRead: (address, slot) => {
					const { slots, replaceStorage } = overrides.get(bytesToHex(address)) ?? {}
					const value = slots?.get(bytesToHex(slot)) ?? (replaceStorage ? 0n : undefined)
					if (value !== undefined) return Effect.succeed(bigintToBytes32(value))
					return hostCallbacks.onStorageRead?.(address, slot) ?? Effect.succeed(new Uint8Array(32))
				},
			} satisfies HostCallbacks)
