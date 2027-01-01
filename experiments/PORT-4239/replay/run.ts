/** What does the original workflow report when its agents admit failure, or are never satisfied? */
import { resolve } from "node:path"
import { type Answer, replay } from "./runtime.js"

const runtime = resolve(import.meta.dirname, "runtime.ts")
Bun.plugin({
	name: "local-stand-ins",
	setup(build) {
		const load = async () => {
			const module = await import(runtime)
			return { exports: { ...module }, loader: "object" as const }
		}
		// Bun takes the JSX import source from the working directory's tsconfig, so cover its default too.
		const names = [
			"smithers",
			"smithers/jsx-runtime",
			"smithers/jsx-dev-runtime",
			"react/jsx-runtime",
			"react/jsx-dev-runtime",
		]
		for (const name of names) build.module(name, load)
		// The workflow only declares tables and executes CREATE TABLE at import; neither affects control flow.
		const column = (): unknown => new Proxy(() => column(), { get: () => column() })
		build.module("drizzle-orm/bun-sqlite", () => ({
			exports: { drizzle: () => ({ $client: { exec: () => undefined } }) },
			loader: "object",
		}))
		build.module("drizzle-orm/sqlite-core", () => ({
			exports: { sqliteTable: (name: string) => ({ name }), text: column, integer: column, primaryKey: column },
			loader: "object",
		}))
	},
})

const task = { id: "T2.5", title: "Node", description: "deploy, then call", acceptance: "correct return" }
/** `green` is what the agents say about tests; `approve` is the reviewers' verdict. */
const agents =
	(green: boolean, approve: boolean): Answer =>
	(id) => {
		if (id === "sprint-plan")
			return { task1: task, task2: task, task3: task, projectComplete: true, reasoning: "all boxes ticked" }
		if (id.startsWith("plan-")) return { plan: "p", filesToCreate: [], filesToModify: [], testStrategy: "t" }
		if (id.startsWith("impl-"))
			return { filesCreated: null, filesModified: null, commitMessage: "c", whatWasDone: "w", testsPassing: green }
		if (id.startsWith("rev-")) return { approved: approve, feedback: "f", issues: approve ? null : ["still broken"] }
		if (id.startsWith("fix-")) return { fixesMade: [], commitMessage: "c", summary: "s" }
		return { coveragePercent: 0, testsAdded: 0, summary: "s", allPass: green }
	}

export const outcomes = async () => {
	const workflow = (await import("../../../scripts/chop-workflow/workflow.tsx")).default
	const cases = [
		["agents claim success", true, true],
		["agents report failing tests", false, true],
		["agents report failing tests and every review rejects", false, false],
	] as const
	return cases.map(([name, green, approve]) => {
		const { outputs, calls } = replay(workflow, agents(green, approve))
		return { name, summary: (outputs.get("sprint-tracker") as { summary: string }).summary, calls: calls.length }
	})
}

if (import.meta.main)
	for (const o of await outcomes()) console.log(`${o.name}: "${o.summary}" (${o.calls} stubbed agent calls)`)
