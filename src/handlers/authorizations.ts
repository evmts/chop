// EIP-7702: accounts that let a contract's code run in their name, by a signed authorization.

import { Effect } from "effect"
import { bytesToHex, hexToBytes } from "../evm/conversions.js"
import type { WasmExecutionError } from "../evm/errors.js"
import type { AccessList, HostAccount, HostCallbacks } from "../evm/wasm.js"

/** Permission to run the code at `address` for the account that signed it. The zero address takes it back. */
export interface Authorization {
	/** Zero is valid on every chain. */
	readonly chainId: bigint
	readonly address: string
	/** Nonce of the signer when the authorization applies. */
	readonly nonce: bigint
	readonly yParity: number
	readonly r: bigint
	readonly s: bigint
}

/** What valid authorizations change before the transaction runs. These changes stay even if it fails. */
export interface Delegations {
	/** Signers before and after, by address. A sender's nonce does not count the transaction itself. */
	readonly accounts: ReadonlyMap<string, { readonly before: HostAccount; readonly after: HostAccount }>
	/** Signers, which start warm. */
	readonly warm: AccessList
	/** Every authorization pays for a new account. This is what comes back for those that existed. */
	readonly refund: bigint
}

export const NO_DELEGATIONS: Delegations = { accounts: new Map(), warm: [], refund: 0n }

const NO_CODE = new Uint8Array(0)
const NOBODY: HostAccount = { nonce: 0n, balance: 0n, code: NO_CODE }
const MAX_NONCE = 2n ** 64n - 1n
const EXISTING_ACCOUNT_REFUND = 12_500n

/** Code that points to the contract whose code runs instead. */
const designator = (address: string) => new Uint8Array([0xef, 0x01, 0x00, ...hexToBytes(address)])
const isDesignator = (code: Uint8Array) => code.length === 23 && bytesToHex(code.slice(0, 3)) === "0xef0100"

const read = (host: HostCallbacks, address: Uint8Array): Effect.Effect<HostAccount, WasmExecutionError> =>
	host.onAccountRead?.(address) ?? Effect.succeed(NOBODY)

/** Apply authorizations in order. An invalid one has no effect, and does not make the transaction invalid. */
export const delegate = (
	host: HostCallbacks,
	{ list, chainId, sender }: { list: readonly Authorization[]; chainId: bigint; sender: string },
): Effect.Effect<Delegations, WasmExecutionError> =>
	Effect.gen(function* () {
		const { authorization } = yield* Effect.promise(() => import("micro-eth-signer"))
		const recover = (item: Authorization) =>
			Effect.try(() => authorization.getAuthority(item).toLowerCase()).pipe(Effect.orElseSucceed(() => undefined))

		const accounts = new Map<string, { before: HostAccount; after: HostAccount }>()
		const signers = new Set<string>()
		let refund = 0n
		for (const item of list) {
			if ((item.chainId !== 0n && item.chainId !== chainId) || item.nonce >= MAX_NONCE) continue
			const signer = yield* recover(item)
			if (signer === undefined) continue
			signers.add(signer)
			const known = accounts.get(signer)
			const before = known?.before ?? (yield* read(host, hexToBytes(signer)))
			const { nonce, balance, code } = known?.after ?? before
			// A contract cannot delegate.
			if (code.length > 0 && !isDesignator(code)) continue
			// The transaction has already used one nonce of its sender.
			const isSender = signer === sender.toLowerCase()
			if (item.nonce !== nonce + (isSender ? 1n : 0n)) continue
			if (isSender || nonce > 0n || balance > 0n || code.length > 0) refund += EXISTING_ACCOUNT_REFUND
			const revokes = BigInt(item.address) === 0n
			const after = { balance, nonce: nonce + 1n, code: revokes ? NO_CODE : designator(item.address) }
			accounts.set(signer, { before, after })
		}
		const warm = [...signers].map((signer) => ({ address: hexToBytes(signer), storageKeys: [] }))
		return { accounts, warm, refund }
	})

/** State with the delegations in place. */
export const delegatedHost = (host: HostCallbacks, { accounts }: Delegations): HostCallbacks =>
	accounts.size === 0
		? host
		: {
				...host,
				onAccountRead: (address) => {
					const changed = accounts.get(bytesToHex(address))
					return changed ? Effect.succeed(changed.after) : read(host, address)
				},
			}

/** Accounts and slots that start warm, signers included. */
export const warmList = (accessList: AccessList | undefined, { warm }: Delegations): { accessList?: AccessList } =>
	warm.length > 0 ? { accessList: [...(accessList ?? []), ...warm] } : accessList ? { accessList } : {}
