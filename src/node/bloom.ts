import { hashHex } from "@tevm/voltaire/Keccak256"
import { bytesToHex } from "../evm/conversions.js"
import type { ReceiptLog } from "./tx-pool.js"

export const logsBloom = (logs: readonly Pick<ReceiptLog, "address" | "topics">[]): string => {
	const bloom = new Uint8Array(256)
	for (const log of logs) {
		for (const key of [log.address, ...log.topics]) {
			const digest = hashHex(key as `0x${string}`)
			for (let i = 0; i < 6; i += 2) {
				const bit = ((digest[i]! << 8) | digest[i + 1]!) & 2047
				const index = 255 - (bit >> 3)
				bloom[index] = bloom[index]! | (1 << (bit & 7))
			}
		}
	}
	return bytesToHex(bloom)
}
