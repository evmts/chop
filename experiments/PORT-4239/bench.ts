/** Latency on identical input. Prints medians and p95 so that noise is visible. */
import { type Abi, type Hex, bytesToHex, encodeFunctionData, hexToBytes } from "viem"
import { startDevnet } from "./devnet.js"
import { CALLER, SELF, direct } from "./direct.js"
import { Reference } from "./reference.js"
import { compile } from "./verify.js"

const measure = async (runs: number, work: () => unknown) => {
	for (let i = 0; i < Math.min(runs, 20); i++) await work()
	const times: number[] = []
	for (let i = 0; i < runs; i++) {
		const start = performance.now()
		await work()
		times.push(performance.now() - start)
	}
	times.sort((a, b) => a - b)
	const at = (q: number) => (times[Math.floor((times.length - 1) * q)] as number).toFixed(3)
	return `median ${at(0.5)} ms, p95 ${at(0.95)} ms (n=${runs})`
}

console.log("1. eth_call over HTTP, bytecode both nodes support")
const inputs: [string, string, number][] = [
	["return 42", "602a60005260206000f3", 1000],
	// Adverse: memory-counter loop that ends only when 2,000,000 gas is exhausted.
	["loop until out of gas", "5b60016000510160005260016000 57".replace(" ", ""), 30],
]
for (const [name, code, runs] of inputs) {
	const answers = []
	for (const target of ["today", "candidate"] as const) {
		const node = await startDevnet(target)
		const call = () => node.rpc("eth_call", [{ data: `0x${code}`, gas: "0x1e8480" }, "latest"])
		const { result, error } = await call()
		answers.push(error ? "an error" : String(result))
		console.log(`   ${name.padEnd(22)} ${target.padEnd(10)} ${await measure(runs, call)}`)
		await node.close()
	}
	console.log(
		`   ${"".padEnd(22)} answers ${answers[0] === answers[1] ? "identical" : `differ: ${answers.join(" / ")}`}`,
	)
}

console.log("2. Compiled Solidity, engine only (today's node cannot execute it)")
const arithmetic = (await compile("contracts/Corpus.sol", true)).get("Arithmetic")
const code = hexToBytes(arithmetic?.deployedBytecode as Hex)
for (const [name, size, runs] of [
	["sort 8 numbers", 8, 300],
	["sort 200, reversed", 200, 12],
] as const) {
	const args = [Array.from({ length: size }, (_, i) => BigInt(size - i))]
	const data = encodeFunctionData({ abi: arithmetic?.abi as Abi, functionName: "sorted", args })
	const reference = await Reference.create([CALLER], false)
	await reference.install(SELF, code)
	const codes = new Map([[SELF, code]])
	const expected = await reference.apply({ from: CALLER, to: SELF, data, gas: 100_000_000n }, false)
	const mine = direct(codes, SELF, hexToBytes(data), 100_000_000)
	if (!mine.success || bytesToHex(mine.output) !== expected.output || BigInt(mine.gasUsed) !== expected.gas)
		throw new Error("results differ")
	console.log(
		`   ${name.padEnd(22)} candidate  ${await measure(runs, () => direct(codes, SELF, hexToBytes(data), 100_000_000))}  [${mine.gasUsed} gas]`,
	)
	console.log(
		`   ${name.padEnd(22)} ethereumjs ${await measure(runs, () => reference.apply({ from: CALLER, to: SELF, data, gas: 100_000_000n }, false))}`,
	)
}
