/**
 * "Will my contract run on `chop node`?" answered per function, for any Solidity file, in one command.
 *
 *   bun certify.ts <today|candidate> <file.sol> [cases=8] [seed=1]
 *
 * Inputs are generated from the ABI with a fixed seed; the reference EVM supplies the right answers.
 */
import { resolve } from "node:path"
import type { Abi, AbiParameter } from "viem"
import type { Target } from "./devnet.js"
import type { Scenario, Step } from "./scenarios.js"
import { type Report, compile, verify } from "./verify.js"

export const random = (seed: number) => {
	let state = seed >>> 0 || 1
	const next = (): number => {
		state ^= state << 13
		state ^= state >>> 17
		state ^= state << 5
		return (state >>> 0) / 2 ** 32
	}
	return { next, below: (n: number) => Math.floor(next() * n) }
}
type Random = ReturnType<typeof random>

const integer = (bits: number, isSigned: boolean, r: Random): bigint => {
	const top = 2n ** BigInt(isSigned ? bits - 1 : bits)
	const edges = [0n, 1n, 2n, top - 1n, ...(isSigned ? [-1n, -top] : [])]
	if (r.next() < 0.5) return edges[r.below(edges.length)] as bigint
	return BigInt(r.below(1_000_000)) % top
}
const hex = (length: number, r: Random) =>
	`0x${Array.from({ length }, () => r.below(256).toString(16).padStart(2, "0")).join("")}`

export const generate = (type: AbiParameter, r: Random): unknown => {
	const array = type.type.match(/^(.*)\[(\d*)\]$/)
	if (array) {
		const length = array[2] ? Number(array[2]) : r.below(5)
		return Array.from({ length }, () => generate({ ...type, type: array[1] as string }, r))
	}
	if (type.type === "tuple") {
		const parts = (type as { components: readonly AbiParameter[] }).components
		if (parts.every((p) => p.name)) return Object.fromEntries(parts.map((p) => [p.name, generate(p, r)]))
		return parts.map((p) => generate(p, r))
	}
	const number = type.type.match(/^(u?)int(\d+)$/)
	if (number) {
		const value = integer(Number(number[2]), number[1] === "", r)
		return Number(number[2]) <= 48 ? Number(value) : value
	}
	if (type.type === "address") return `@${r.below(4)}`
	if (type.type === "bool") return r.next() < 0.5
	if (type.type === "string") return "sample text ".repeat(r.below(6))
	if (type.type === "bytes") return hex(r.below(80), r)
	const fixed = type.type.match(/^bytes(\d+)$/)
	if (fixed) return hex(Number(fixed[1]), r)
	throw new Error(`No generator for ABI type ${type.type}`)
}

export const generated = async (source: string, cases: number, seed: number): Promise<Scenario[]> => {
	const scenarios: Scenario[] = []
	for (const contract of (await compile(source, true)).values()) {
		if (contract.bytecode === "0x") continue // interfaces and abstract contracts cannot be deployed
		for (let deployment = 0; deployment < 4; deployment++) {
			const r = random(seed * 7919 + deployment)
			const abi = contract.abi as Abi
			const constructor = abi.find((x) => x.type === "constructor")
			const functions = abi.filter((x) => x.type === "function")
			const steps: Step[] = [{ contract: contract.name, args: (constructor?.inputs ?? []).map((i) => generate(i, r)) }]
			for (let round = 0; round < cases; round++) {
				for (const fn of functions) {
					if (r.next() < 0.5) continue // vary the order of state changes between deployments
					steps.push({
						contract: contract.name,
						fn: fn.name,
						args: fn.inputs.map((i) => generate(i, r)),
						sender: r.below(3),
						...(fn.stateMutability === "payable" ? { value: BigInt(r.below(1000)) } : {}),
					})
				}
			}
			scenarios.push({ name: contract.name, source, steps })
		}
	}
	return scenarios
}

export type Verdict = "runs" | "FAILS" | "only reverts"
/** Agreement on reverts alone is not evidence that a function works, so it gets its own verdict. */
export const verdicts = (report: Report): Map<string, Verdict> =>
	new Map(
		[...report.subjects].map(([subject, ok]) => [
			subject,
			!ok ? "FAILS" : report.findings.some((f) => f.subject === subject && f.completed) ? "runs" : "only reverts",
		]),
	)

if (import.meta.main) {
	const [target, file, cases = "8", seed = "1"] = process.argv.slice(2)
	if (!target || !file) throw new Error("usage: bun certify.ts <today|candidate> <file.sol> [cases] [seed]")
	const started = performance.now()
	const report = await verify(target as Target, await generated(resolve(file), Number(cases), Number(seed)), [true])
	const results = verdicts(report)
	for (const [subject, verdict] of results) {
		const mine = report.findings.filter((f) => f.subject === subject)
		const why = mine.find((f) => !f.agrees)
		const completed = mine.filter((f) => f.completed).length
		const reason = why ? (why.blocker ?? why.detail) : verdict === "FAILS" ? "contract did not deploy" : undefined
		console.log(
			`${verdict.padEnd(12)}  ${subject}  [${completed} completed, ${mine.length - completed} reverted]${reason ? `  (${reason})` : ""}`,
		)
	}
	const good = [...results.values()].filter((v) => v === "runs").length
	const seconds = ((performance.now() - started) / 1000).toFixed(1)
	console.log(
		`${good}/${results.size} functions certified over ${report.findings.length} generated interactions in ${seconds} s`,
	)
	process.exit(good === results.size ? 0 : 1)
}
