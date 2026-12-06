// Bun from the repo root. Cold samples include process startup and import.
// Warm samples measure one already-loaded calculator call. Both use identical inputs.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { calculateIntrinsicGas } from "../src/evm/intrinsic-gas.ts"

const spec = {
	hardfork: "prague",
	isEip2028Enabled: true, isEip2930Enabled: true, isEip3860Enabled: true,
	isEip7623Enabled: true, isEip7702Enabled: true,
}
const params = {data: Uint8Array.from({length: 4096}, (_, i) => i % 4), isCreate: true}
const tokens = 1024n + 4n * 3072n
const floor = 21000n + 10n * tokens
const standard = 53000n + 4n * tokens + 2n * 128n
const expected = floor > standard ? floor : standard

if (process.argv[2] === "--cold") {
	console.log(calculateIntrinsicGas(params, spec).toString())
} else {
	const samples = {warm: [], cold: []}
	for (let i = 0; i < 16; i++) assert.equal(calculateIntrinsicGas(params, spec), expected)
	for (let i = 0; i < 101; i++) {
		for (const mode of i % 2 === 0 ? ["warm", "cold"] : ["cold", "warm"]) {
			const start = process.hrtime.bigint()
			let result
			if (mode === "cold") {
				const proc = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--cold"], {encoding: "utf8"})
				if (proc.error) throw proc.error
				assert.equal(proc.status, 0, proc.stderr)
				result = proc.stdout.trim()
			} else {
				result = calculateIntrinsicGas(params, spec)
			}
			const ns = Number(process.hrtime.bigint() - start)
			assert.equal(String(result), expected.toString(), mode)
			samples[mode].push(ns / 1e6)
		}
	}
	for (const [mode, values] of Object.entries(samples)) {
		values.sort((a, b) => a - b)
		const q = p => values[Math.ceil(values.length * p) - 1]
		console.log(JSON.stringify({benchmark: "prague-intrinsic-gas", mode, unit: "ms",
			samples: values.length, median: q(.5), p95: q(.95), p99: q(.99), iqr: q(.75) - q(.25), gas: String(expected)}))
	}
}
