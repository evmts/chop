import { Effect } from "effect"
import { Address } from "voltaire-effect"
import { addressHex, bigintToBytes32, byteData, bytesToHex, hexToBytes, unsigned } from "../evm/conversions.js"
import { ConversionError } from "../evm/errors.js"
import { type AccessListEntry, intrinsicGasCosts } from "../evm/intrinsic-gas.js"
import type { HostCallbacks } from "../evm/wasm.js"
import { codeHash } from "../state/account.js"
import type { TevmNodeShape } from "./index.js"
import type { PoolTransaction } from "./tx-pool.js"

export type ExecutionContext = Pick<TevmNodeShape, "evm" | "hostAdapter" | "releaseSpec">

export const parseAccessList = (list: unknown): readonly AccessListEntry[] => {
	if (!Array.isArray(list)) throw new ConversionError({ message: "Expected access list" })
	return list.map((entry) => {
		if (!Array.isArray(entry?.storageKeys)) throw new ConversionError({ message: "Expected storage keys" })
		return {
			address: addressHex(entry.address),
			storageKeys: entry.storageKeys.map((key: unknown) => {
				const hex = byteData(key)
				if (hex.length !== 66) throw new ConversionError({ message: "Expected 32-byte storage key" })
				return hex
			}),
		}
	})
}

export const prepare = (
	node: ExecutionContext,
	params: {
		readonly data?: string
		readonly to?: string
		readonly gas?: bigint
		readonly value?: bigint
		readonly accessList?: readonly AccessListEntry[]
	},
) => {
	const data = hexToBytes(byteData(params.data ?? "0x"))
	const isCreate = params.to === undefined
	if (!isCreate) addressHex(params.to)
	if (isCreate && node.releaseSpec.isEip3860Enabled && data.length > 49_152) {
		throw new ConversionError({ message: "Init code exceeds 49152 bytes" })
	}
	if (params.accessList && !node.releaseSpec.isEip2930Enabled) {
		throw new ConversionError({ message: "Access lists are disabled" })
	}
	const accessList = params.accessList === undefined ? undefined : parseAccessList(params.accessList)
	const costs = intrinsicGasCosts({ data, isCreate, ...(accessList ? { accessList } : {}) }, node.releaseSpec)
	return { data, accessList, ...costs, gas: unsigned(params.gas ?? 10_000_000n), value: unsigned(params.value ?? 0n) }
}

export const effectivePrice = (tx: PoolTransaction, base: bigint) => {
	if (tx.maxFeePerGas === undefined) return tx.gasPrice
	const price = base + (tx.maxPriorityFeePerGas ?? 0n)
	return price < tx.maxFeePerGas ? price : tx.maxFeePerGas
}

/** The EVM observes the endowment, including in read-only simulations. */
export const valueCallbacks = (
	node: ExecutionContext,
	from: string | undefined,
	to: string | undefined,
	value = 0n,
): HostCallbacks => {
	const callbacks = node.hostAdapter.hostCallbacks
	if (!value || !to || from?.toLowerCase() === to.toLowerCase()) return callbacks
	return {
		...callbacks,
		onBalanceRead: (address) =>
			Effect.gen(function* () {
				const balance = (yield* node.hostAdapter.getAccount(address)).balance
				const key = bytesToHex(address)
				const delta = key === to.toLowerCase() ? value : key === from?.toLowerCase() ? -value : 0n
				return bigintToBytes32(balance + delta)
			}),
	}
}

/** Execute without mutation. The caller may still defer this transaction for block capacity. */
export const simulate = (node: ExecutionContext, tx: PoolTransaction, recordTrace = true) =>
	Effect.gen(function* () {
		const { data, standard, minimum } = prepare(node, tx)
		const gas = tx.gas - standard
		const create = tx.to === undefined
		const target =
			tx.to === undefined
				? yield* Address.calculateCreateAddress(yield* Address.fromHex(tx.from).pipe(Effect.orDie), tx.nonce).pipe(
						Effect.orDie,
					)
				: hexToBytes(tx.to)
		const address = bytesToHex(target)
		const recipient = yield* node.hostAdapter.getAccount(target)
		const collision = create && (recipient.nonce !== 0n || recipient.code.length > 0)
		const params = {
			bytecode: create ? data : recipient.code,
			caller: hexToBytes(tx.from),
			address: target,
			value: bigintToBytes32(tx.value),
			gas,
			...(create ? {} : { calldata: data }),
		}
		const callbacks = valueCallbacks(node, tx.from, address, tx.value)
		const execution: ReturnType<ExecutionContext["evm"]["executeWithTrace"]> = recordTrace
			? node.evm.executeWithTrace(params, callbacks)
			: node.evm.executeAsync(params, callbacks).pipe(Effect.map((r) => ({ ...r, structLogs: [] })))
		const result = collision
			? undefined
			: yield* execution.pipe(Effect.catchTag("WasmExecutionError", () => Effect.succeed(undefined)))

		const code = create && result?.success ? result.output : new Uint8Array(0)
		const spent = (result?.gasUsed ?? gas) + BigInt(code.length) * 200n
		const halted = !result || code.length > 24_576 || code[0] === 0xef || spent > gas
		const success = !halted && result?.success === true
		const used = halted ? tx.gas : standard + spent
		const gasUsed = used < minimum ? minimum : used
		const executed: PoolTransaction = {
			...tx,
			gasUsed,
			status: success ? 1 : 0,
			...(create && success ? { contractAddress: address } : {}),
			logs: (success ? (result?.logs ?? []) : []).map((log) => ({
				address: bytesToHex(log.address),
				topics: log.topics.map(bytesToHex),
				data: bytesToHex(log.data),
			})),
			trace: {
				failed: !success,
				gas: gasUsed,
				returnValue: halted || !result ? "0x" : bytesToHex(result.output),
				structLogs: result?.structLogs ?? [],
			},
		}
		const commit = Effect.gen(function* () {
			const sender = hexToBytes(tx.from)
			const account = yield* node.hostAdapter.getAccount(sender)
			const transfer = success && tx.from !== address ? tx.value : 0n
			yield* node.hostAdapter.setAccount(sender, {
				...account,
				nonce: tx.nonce + 1n,
				balance: account.balance - transfer - gasUsed * tx.gasPrice,
			})
			if (!success) return
			if (create || transfer > 0n) {
				yield* node.hostAdapter.setAccount(target, {
					...recipient,
					balance: recipient.balance + transfer,
					...(create ? { nonce: 1n, code, codeHash: codeHash(code) } : {}),
				})
			}
			for (const write of result?.storageWrites ?? []) {
				yield* node.hostAdapter.setStorage(write.address, write.slot, write.value).pipe(Effect.orDie)
			}
		})
		return { executed, gasUsed, commit }
	})
