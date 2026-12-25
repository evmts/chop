/** Drives the candidate engine with in-memory accounts, without chop. Used for fuzzing and engine benchmarks. */
import { type HostAccount, Machine, type Outcome } from "./engine.js"

export const CALLER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
export const SELF = "0x1000000000000000000000000000000000000001"
export const HELPER = "0x1000000000000000000000000000000000000002"

export const direct = (codes: ReadonlyMap<string, Uint8Array>, to: string, data: Uint8Array, gas: number): Outcome => {
	const steps = new Machine({ number: 0n, timestamp: 0n, gasLimit: 0n, baseFee: 0n, chainId: 31337n }).execute({
		code: codes.get(to) as Uint8Array,
		address: BigInt(to),
		caller: BigInt(CALLER),
		value: 0n,
		data,
		gas,
	})
	const byNumber = new Map([...codes].map(([address, code]) => [BigInt(address), code]))
	let reply: HostAccount | bigint = 0n
	for (;;) {
		const next = steps.next(reply)
		if (next.done) return next.value
		const request = next.value
		if (request.kind === "storage") reply = 0n
		else {
			const funded = request.address === BigInt(CALLER)
			reply = {
				balance: funded ? 10_000n * 10n ** 18n : 0n,
				nonce: funded ? 1n : 0n,
				code: byNumber.get(request.address) ?? new Uint8Array(0),
			}
		}
	}
}
export const word = (n: bigint) => n.toString(16).padStart(64, "0")
