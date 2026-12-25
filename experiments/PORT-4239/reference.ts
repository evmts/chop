/** The referee: a persistent account state over the established `@ethereumjs/evm` implementation. */
import { Common, Hardfork, Mainnet } from "@ethereumjs/common"
import { type EVM, createEVM } from "@ethereumjs/evm"
import { SimpleStateManager } from "@ethereumjs/statemanager"
import { createAccount, createAddressFromString } from "@ethereumjs/util"
import { type Hex, bytesToHex, hexToBytes } from "viem"

export type RpcLog = { readonly address: string; readonly topics: readonly string[]; readonly data: string }
export type Observed = {
	readonly success: boolean
	readonly output: Hex
	readonly logs: readonly RpcLog[]
	readonly created?: string
	/** Execution gas before refunds, without the intrinsic transaction cost. */
	readonly gas: bigint
	/** Opcodes the reference actually executed. */
	readonly opcodes: ReadonlySet<number>
}
export type Transaction = { from: string; to?: string; data: Hex; value?: bigint; gas?: bigint }

export class Reference {
	private opcodes = new Set<number>()
	/** Every storage slot that any transaction wrote, as `address:slot`. */
	readonly written = new Set<string>()

	private constructor(
		private readonly evm: EVM,
		private readonly state: SimpleStateManager,
		record: boolean,
	) {
		if (!record) return
		evm.events.on("step", (step) => {
			this.opcodes.add(step.opcode.code)
			if (step.opcode.code === 0x55) {
				const slot = (step.stack.at(-1) as bigint).toString(16).padStart(64, "0")
				this.written.add(`${step.address.toString()}:0x${slot}`)
			}
		})
	}

	static async create(funded: readonly string[], record = true): Promise<Reference> {
		const common = new Common({ chain: { ...Mainnet, chainId: 31337 }, hardfork: Hardfork.Prague })
		const state = new SimpleStateManager({ common })
		const evm = (await createEVM({ common, stateManager: state })) as EVM
		for (const address of funded) {
			await state.putAccount(createAddressFromString(address), createAccount({ balance: 10_000n * 10n ** 18n }))
		}
		return new Reference(evm, state, record)
	}

	async apply(tx: Transaction, commit: boolean): Promise<Observed> {
		this.opcodes = new Set()
		const { evm, state } = this
		const before = new Set(this.written)
		const caller = createAddressFromString(tx.from)
		if (!commit) await state.checkpoint()
		evm.journal.addAlwaysWarmAddress(caller.toString())
		if (tx.to) evm.journal.addAlwaysWarmAddress(tx.to.toLowerCase())
		// A standalone runCall leaves transaction set-up to the caller: EIP-2929 precompiles, EIP-3651 coinbase.
		for (let i = 0; i <= 0x11; i++) evm.journal.addAlwaysWarmAddress(`0x${i.toString(16).padStart(40, "0")}`)
		const { execResult, createdAddress } = await evm.runCall({
			caller,
			...(tx.to ? { to: createAddressFromString(tx.to) } : {}),
			data: hexToBytes(tx.data),
			value: tx.value ?? 0n,
			gasLimit: tx.gas ?? 10_000_000n,
		})
		await evm.journal.cleanup()
		evm.transientStorage.clear()
		state.originalStorageCache.clear()
		if (!commit) {
			await state.revert()
			this.written.clear()
			for (const key of before) this.written.add(key)
		}
		return {
			success: execResult.exceptionError === undefined,
			output: bytesToHex(execResult.returnValue),
			logs: (execResult.logs ?? []).map(([address, topics, data]) => ({
				address: bytesToHex(address),
				topics: topics.map((topic) => bytesToHex(topic)),
				data: bytesToHex(data),
			})),
			...(createdAddress ? { created: createdAddress.toString() } : {}),
			gas: execResult.executionGasUsed,
			opcodes: this.opcodes,
		}
	}

	/** Place code directly, for engine-level comparisons that skip deployment. */
	async install(address: string, code: Uint8Array): Promise<void> {
		await this.state.putCode(createAddressFromString(address), code)
	}

	async storage(address: string, slot: Hex): Promise<bigint> {
		const value = await this.state.getStorage(createAddressFromString(address), hexToBytes(slot))
		return value.length === 0 ? 0n : BigInt(bytesToHex(value))
	}
}
