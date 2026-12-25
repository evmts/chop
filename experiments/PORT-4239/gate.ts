import type { Target } from "./devnet.js"
/**
 * The replacement for "all three reviewers approved": completion is computed, never claimed.
 *
 *   bun gate.ts [today|candidate]      exit 0 only when complete, 1 when incomplete, 2 when the gate is blind
 */
import type { Fault } from "./engine.js"
import { corpus } from "./scenarios.js"
import { type Report, plan, probeOpcodes, verify } from "./verify.js"

export const faults: readonly Fault[] = [
	"sar-as-shr",
	"sstore-dropped",
	"log-topics-reversed",
	"revert-keeps-writes",
	"caller-lost-in-delegatecall",
	"return-data-stale",
	"signextend-noop",
	"mapping-hash-truncated",
]
export const working = (report: Report): string[] => [...report.subjects].filter(([, ok]) => ok).map(([name]) => name)

/** A gate that passes a broken engine proves nothing, so each seeded defect must change the result. */
export const survivors = async (baseline: Report): Promise<Fault[]> => {
	const alive: Fault[] = []
	for (const fault of faults) {
		const report = await verify(fault, corpus)
		if (working(report).length >= working(baseline).length) alive.push(fault)
	}
	return alive
}

if (import.meta.main) {
	const target = (process.argv[2] ?? "today") as Target
	const report = await verify(target, corpus)
	const passed = working(report)
	console.log(`${target}: ${passed.length}/${report.subjects.size} contract functions behave like the reference EVM`)
	for (const [subject, ok] of report.subjects) {
		const why = report.findings.find((f) => f.subject === subject && !f.agrees)
		console.log(`  ${ok ? "works" : "FAILS"}  ${subject}${why ? `  (${why.blocker ?? why.detail})` : ""}`)
	}
	const supported = await probeOpcodes(target)
	const next = plan(report.findings, supported).filter((m) => m.add.length > 0)
	if (next.length > 0) {
		console.log("Shortest route, by opcodes to add:")
		for (const { add, total } of next)
			console.log(
				`  +${add.length} (${add.map((op) => op.toString(16).padStart(2, "0")).join(" ")}) -> ${total}/${report.subjects.size} functions within reach`,
			)
	}
	const beyond = [
		...new Set(report.findings.flatMap((f) => (f.blocker && !/opcode/.test(f.blocker) ? [f.blocker] : []))),
	]
	if (beyond.length > 0) console.log(`Needs more than an opcode: ${beyond.join("; ")}`)
	const alive = await survivors(await verify("candidate", corpus))
	console.log(
		`Negative controls: ${faults.length - alive.length}/${faults.length} seeded engine defects detected${alive.length ? `; missed ${alive.join(", ")}` : ""}`,
	)
	const complete = passed.length === report.subjects.size
	console.log(alive.length > 0 ? "VERDICT: gate is blind" : complete ? "VERDICT: complete" : "VERDICT: not complete")
	process.exit(alive.length > 0 ? 2 : complete ? 0 : 1)
}
