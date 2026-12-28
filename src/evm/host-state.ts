import type { AccountFields, StateManagerInterface } from "@ethereumjs/common"
import { Account, type Address } from "@ethereumjs/util"
import { hash as keccak256 } from "@tevm/voltaire/Keccak256"
import { Effect, Exit, Runtime } from "effect"
import { bigintToBytes32, bytesToBigint, bytesToHex, hexToBytes } from "./conversions.js"
import { WasmExecutionError } from "./errors.js"
import type { AccountWrite, HostAccount, HostCallbacks, HostReads, StorageWrite } from "./wasm.js"

const NO_BYTES = new Uint8Array(0)

/** Overrides for the sender, whose stored account does not yet reflect the running transaction. */
export interface SenderView {
	readonly address: string
	/** Nonce of the transaction. */
	readonly nonce?: bigint
	/** Gas payment withheld from the balance while the code runs. */
	readonly prepaidGas: bigint
}

/** Serve recorded reads, so a finished execution runs again exactly as it did. */
export const hostFromReads = ({ accounts, slots, blockHashes }: HostReads): HostCallbacks => {
	const recorded = <A>(value: A | undefined, what: string) =>
		value === undefined
			? Effect.fail(new WasmExecutionError({ message: `The original execution did not read ${what}` }))
			: Effect.succeed(value)
	return {
		onAccountRead: (address) => {
			const key = bytesToHex(address)
			return recorded(accounts.get(key), `account ${key}`)
		},
		onStorageRead: (address, slot) => {
			const key = bytesToHex(address) + bytesToHex(slot)
			return Effect.map(recorded(slots.get(key), `slot ${key}`), bigintToBytes32)
		},
		onBlockHash: (number) => recorded(blockHashes.get(number), `block hash ${number}`),
	}
}

/** Changes left by a successful execution. Apply deletions first, then accounts, then storage. */
export interface StateChanges {
	readonly deletedAccounts: readonly Uint8Array[]
	readonly accountWrites: readonly AccountWrite[]
	readonly storageWrites: readonly StorageWrite[]
}

/**
 * Account and storage view for one execution. Reads fall through to the host once per key.
 * Writes stay in memory, so a failed or simulated execution leaves the host untouched.
 */
export class HostState implements StateManagerInterface {
	/** Cause of the first failed host read. EthereumJS sees only the rejection. */
	failure: Effect.Effect<never, WasmExecutionError> | undefined

	private readonly base = new Map<string, HostAccount>()
	private readonly hostAccounts = new Map<string, HostAccount>()
	private readonly baseSlots = new Map<string, bigint>()
	private readonly blockHashes = new Map<bigint, Uint8Array>()
	readonly reads: HostReads = {
		accounts: this.hostAccounts,
		slots: this.baseSlots,
		blockHashes: this.blockHashes,
	}
	private readonly accounts = new Map<string, HostAccount | undefined>()
	private readonly slots = new Map<string, Map<string, bigint>>()
	/** Accounts whose stored slots no longer apply. */
	private readonly cleared = new Set<string>()
	private readonly undo: (() => void)[] = []
	private readonly checkpoints: number[] = []

	constructor(
		private readonly runtime: Runtime.Runtime<never>,
		private readonly host: HostCallbacks,
		private readonly sender: SenderView,
	) {}

	private async read<A>(effect: Effect.Effect<A, WasmExecutionError>): Promise<A> {
		const exit = await Runtime.runPromiseExit(this.runtime)(effect)
		if (Exit.isSuccess(exit)) return exit.value
		this.failure ??= Effect.failCause(exit.cause)
		throw new Error("Host state read failed")
	}

	async blockHash(number: bigint): Promise<Uint8Array> {
		const hash = this.host.onBlockHash ? await this.read(this.host.onBlockHash(number)) : new Uint8Array(32)
		this.blockHashes.set(number, hash)
		return hash
	}

	private set<K, V>(map: Map<K, V>, key: K, value: V): void {
		const known = map.has(key)
		const previous = map.get(key)
		this.undo.push(() => {
			if (known) map.set(key, previous as V)
			else map.delete(key)
		})
		map.set(key, value)
	}

	private async baseAccount(key: string): Promise<HostAccount> {
		const cached = this.base.get(key)
		if (cached) return cached
		const bytes = hexToBytes(key)
		let account: HostAccount
		if (this.host.onAccountRead) account = await this.read(this.host.onAccountRead(bytes))
		else {
			const balance = this.host.onBalanceRead ? bytesToBigint(await this.read(this.host.onBalanceRead(bytes))) : 0n
			account = { nonce: 0n, balance, code: NO_BYTES }
		}
		this.hostAccounts.set(key, account)
		if (key === this.sender.address) {
			const balance = account.balance - this.sender.prepaidGas
			account = { ...account, nonce: this.sender.nonce ?? account.nonce, balance: balance < 0n ? 0n : balance }
		}
		this.base.set(key, account)
		return account
	}

	private async current(key: string): Promise<HostAccount | undefined> {
		return this.accounts.has(key) ? this.accounts.get(key) : this.baseAccount(key)
	}

	async getAccount(address: Address): Promise<Account | undefined> {
		const key = address.toString()
		const account = await this.current(key)
		if (!account) return undefined
		const { nonce, balance, code } = account
		// The host reports absent accounts as empty. An empty account written here does exist, as when
		// its first code runs.
		if (!this.accounts.has(key) && nonce === 0n && balance === 0n && code.length === 0) return undefined
		// Omitting the hash selects the hash of empty code.
		return new Account(nonce, balance, undefined, code.length === 0 ? undefined : keccak256(code))
	}

	async putAccount(address: Address, account?: Account): Promise<void> {
		const key = address.toString()
		const code = (await this.current(key))?.code ?? NO_BYTES
		this.set(this.accounts, key, account && { nonce: account.nonce, balance: account.balance, code })
	}

	async deleteAccount(address: Address): Promise<void> {
		await this.clearStorage(address)
		this.set(this.accounts, address.toString(), undefined)
	}

	async modifyAccountFields(address: Address, fields: AccountFields): Promise<void> {
		const key = address.toString()
		const { nonce, balance, code } = (await this.current(key)) ?? { nonce: 0n, balance: 0n, code: NO_BYTES }
		this.set(this.accounts, key, { nonce: fields.nonce ?? nonce, balance: fields.balance ?? balance, code })
	}

	async putCode(address: Address, code: Uint8Array): Promise<void> {
		const key = address.toString()
		const { nonce, balance } = (await this.current(key)) ?? { nonce: 0n, balance: 0n }
		this.set(this.accounts, key, { nonce, balance, code })
	}

	async getCode(address: Address): Promise<Uint8Array> {
		return (await this.current(address.toString()))?.code ?? NO_BYTES
	}

	async getCodeSize(address: Address): Promise<number> {
		return (await this.getCode(address)).length
	}

	/** Value a slot held before this execution. */
	private async baseSlot(account: string, slot: string): Promise<bigint> {
		const key = account + slot
		const cached = this.baseSlots.get(key)
		if (cached !== undefined) return cached
		const value = this.host.onStorageRead
			? bytesToBigint(await this.read(this.host.onStorageRead(hexToBytes(account), hexToBytes(slot))))
			: 0n
		this.baseSlots.set(key, value)
		return value
	}

	async getStorage(address: Address, slot: Uint8Array): Promise<Uint8Array> {
		const account = address.toString()
		const key = bytesToHex(slot)
		const written = this.slots.get(account)?.get(key)
		if (written !== undefined) return bigintToBytes32(written)
		return this.cleared.has(account) ? new Uint8Array(32) : bigintToBytes32(await this.baseSlot(account, key))
	}

	async putStorage(address: Address, slot: Uint8Array, value: Uint8Array): Promise<void> {
		const account = address.toString()
		let slots = this.slots.get(account)
		if (!slots) {
			slots = new Map()
			this.set(this.slots, account, slots)
		}
		this.set(slots, bytesToHex(slot), bytesToBigint(value))
	}

	async clearStorage(address: Address): Promise<void> {
		const account = address.toString()
		if (this.slots.has(account)) this.set(this.slots, account, new Map())
		if (this.cleared.has(account)) return
		this.cleared.add(account)
		this.undo.push(() => this.cleared.delete(account))
	}

	/** EIP-2200 prices SSTORE against the value from before the transaction. */
	readonly originalStorageCache = {
		get: async (address: Address, slot: Uint8Array): Promise<Uint8Array> => {
			const account = address.toString()
			return this.cleared.has(account)
				? new Uint8Array(32)
				: bigintToBytes32(await this.baseSlot(account, bytesToHex(slot)))
		},
		clear: (): void => {},
	}

	async checkpoint(): Promise<void> {
		this.checkpoints.push(this.undo.length)
	}

	async commit(): Promise<void> {
		this.checkpoints.pop()
	}

	async revert(): Promise<void> {
		const start = this.checkpoints.pop() ?? 0
		while (this.undo.length > start) this.undo.pop()?.()
	}

	/** Everything that differs from the host. */
	changes(): StateChanges {
		const deletedAccounts: Uint8Array[] = [...this.cleared].map(hexToBytes)
		const accountWrites: AccountWrite[] = []
		for (const [key, account] of this.accounts) {
			if (!account) continue
			const { nonce, balance, code } = account
			const before = this.base.get(key)
			const codeChanged = !before || before.code !== code || this.cleared.has(key)
			if (before && !codeChanged && before.nonce === nonce && before.balance === balance) continue
			accountWrites.push({ address: hexToBytes(key), nonce, balance, ...(codeChanged ? { code } : {}) })
		}
		const storageWrites = [...this.slots].flatMap(([account, slots]) =>
			[...slots].map(([slot, value]) => ({ address: hexToBytes(account), slot: hexToBytes(slot), value })),
		)
		return { deletedAccounts, accountWrites, storageWrites }
	}

	clearCaches(): void {}

	// One execution has no trie. The EVM asks for a root only on stateless forks.
	getStateRoot(): Promise<Uint8Array> {
		return Promise.reject(new Error("State roots are not available"))
	}
	setStateRoot(): Promise<void> {
		return Promise.reject(new Error("State roots are not available"))
	}
	async hasStateRoot(): Promise<boolean> {
		return false
	}
	shallowCopy(): StateManagerInterface {
		return new HostState(this.runtime, this.host, this.sender)
	}
}
