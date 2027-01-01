/**
 * Runs scenarios through a devnet and through the reference, and compares what a user can observe:
 * call results, transaction status, emitted events, created addresses and final storage.
 */
import { resolve } from "node:path"
import {
	type Abi,
	type AbiFunction,
	type Hex,
	decodeErrorResult,
	decodeFunctionResult,
	encodeDeployData,
	encodeFunctionData,
} from "viem"
import { type CompiledContract, compileSolidity } from "../../src/compiler/compile.js"
import { type Devnet, type Target, startDevnet } from "./devnet.js"
import { Reference, type RpcLog } from "./reference.js"
import type { Scenario, Step } from "./scenarios.js"

export type Finding = {
	readonly scenario: string
	/** `Contract.function`, or `Contract.constructor`. */
	readonly subject: string
	readonly agrees: boolean
	/** Whether the reference completed the step; a subject that only ever reverts is weak evidence. */
	readonly completed: boolean
	readonly detail?: string
	/** The engine's own explanation, when it refused to continue. */
	readonly blocker?: string
	readonly opcodes: readonly number[]
}

const compiled = new Map<string, Promise<ReadonlyMap<string, CompiledContract>>>()
export const compile = (source: string, optimize: boolean): Promise<ReadonlyMap<string, CompiledContract>> => {
	const key = `${source}:${optimize}`
	const known = compiled.get(key)
	if (known) return known
	const fresh = compileSolidity({ path: resolve(import.meta.dirname, source) }, { optimize, runs: 200 }).then(
		({ contracts, diagnostics }) => {
			const errors = diagnostics.filter((d) => d.severity === "error")
			if (errors.length > 0) throw new Error(errors.map((d) => d.formattedMessage).join("\n"))
			return new Map(contracts.map((c) => [c.name, c]))
		},
	)
	compiled.set(key, fresh)
	return fresh
}

const short = (x: unknown): string => {
	const text = typeof x === "string" ? x : JSON.stringify(x)
	return text.length > 90 ? `${text.slice(0, 87)}...` : text
}
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, v) =>
		typeof v === "bigint" || typeof v === "number" ? `${v}` : typeof v === "string" ? v.toLowerCase() : v,
	)
const logsOf = (logs: readonly RpcLog[]): string =>
	canonical(logs.map(({ address, topics, data }) => ({ address, topics, data })))

/** Check the hand-written expectation against the reference, so that the referee is itself refereed. */
const checkExpectation = (
	step: Step,
	abi: Abi,
	success: boolean,
	output: Hex,
	isView: boolean,
	place: (x: unknown) => unknown,
) => {
	if (step.expect === undefined || !step.fn) return
	const wanted = step.expect as { revert?: string }
	let actual: unknown
	let expected: unknown = place(step.expect)
	if (typeof wanted === "object" && wanted !== null && "revert" in wanted) {
		expected = wanted.revert
		actual = success ? "success" : decodeErrorResult({ abi, data: output }).errorName
	} else if (!isView && step.expect === true) actual = success
	else actual = success ? decodeFunctionResult({ abi, functionName: step.fn, data: output }) : "revert"
	if (canonical(actual) !== canonical(expected)) {
		throw new Error(
			`Reference disagrees with the hand-written expectation for ${step.contract}.${step.fn}: ${canonical(actual)} instead of ${canonical(expected)}`,
		)
	}
}

const runScenario = async (scenario: Scenario, devnet: Devnet, optimize: boolean): Promise<Finding[]> => {
	const contracts = await compile(scenario.source, optimize)
	const reference = await Reference.create(devnet.accounts)
	const deployed = new Map<string, string>()
	const findings: Finding[] = []

	const place = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(place)
		if (typeof value === "string" && /^@\d$/.test(value)) return devnet.accounts[Number(value.slice(1))]
		if (typeof value === "string" && /^\$\w+$/.test(value)) return deployed.get(value.slice(1))
		if (typeof value === "object" && value !== null)
			return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, place(v)]))
		return value
	}

	for (const step of scenario.steps) {
		const contract = contracts.get(step.contract)
		if (!contract) throw new Error(`No contract ${step.contract} in ${scenario.source}`)
		const abi = contract.abi as Abi
		const args = (step.args ?? []).map(place)
		const from = devnet.accounts[step.sender ?? 0] as string
		const entry = abi.find((x): x is AbiFunction => x.type === "function" && x.name === step.fn)
		const isView = entry?.stateMutability === "view" || entry?.stateMutability === "pure"
		const data = step.fn
			? encodeFunctionData({ abi, functionName: step.fn, args })
			: encodeDeployData({ abi, bytecode: contract.bytecode as Hex, args })
		const to = step.fn ? (deployed.get(step.contract) as string) : undefined
		const call = {
			from,
			...(to ? { to } : {}),
			data,
			...(step.value !== undefined ? { value: `0x${step.value.toString(16)}` } : {}),
		}
		const expected = await reference.apply(
			{ from, ...(to ? { to } : {}), data, ...(step.value !== undefined ? { value: step.value } : {}) },
			!isView,
		)
		checkExpectation(step, abi, expected.success, expected.output, isView, place)
		if (expected.created) deployed.set(step.contract, expected.created)

		let detail: string | undefined
		// Dry-run first: a refused execution is only explained by eth_call, because a receipt has no reason.
		const dry = await devnet.rpc("eth_call", [call, "latest"])
		const blocker = dry.error?.match(/Unsupported.*/)?.[0]
		// An error is the right answer when the reference also stops without return data.
		const failsAlike = !blocker && !expected.success && expected.output === "0x"
		if (dry.error) detail = failsAlike ? undefined : `eth_call failed: ${dry.error}`
		else if (dry.result !== expected.output && !(step.fn === undefined && expected.success))
			detail = `returned ${short(dry.result)} instead of ${short(expected.output)}`
		else {
			// chop's eth_call returns revert data as an ordinary result, so success is only visible here.
			const estimate = await devnet.rpc("eth_estimateGas", [call])
			if ((estimate.error === undefined) !== expected.success)
				detail = `${estimate.error ? "reverts" : "succeeds"} where the reference ${expected.success ? "succeeds" : "reverts"}`
		}
		if (!isView) {
			const sent = await devnet.rpc("eth_sendTransaction", [call])
			const receipt = (await devnet.rpc("eth_getTransactionReceipt", [sent.result])).result as
				| { status: string; logs: RpcLog[]; contractAddress: string | null }
				| undefined
			if (sent.error || !receipt) detail = `transaction rejected: ${sent.error}`
			else if ((receipt.status === "0x1") !== expected.success)
				detail ??= `status ${receipt.status}, reference ${expected.success ? "succeeds" : "reverts"}`
			else if (logsOf(receipt.logs) !== logsOf(expected.logs)) detail ??= "different events"
			else if (expected.success && canonical(receipt.contractAddress ?? undefined) !== canonical(expected.created))
				detail ??= "different contract address"
			for (const key of reference.written) {
				const [address, slot] = key.split(":") as [string, Hex]
				const stored = (await devnet.rpc("eth_getStorageAt", [address, slot, "latest"])).result as string
				if (BigInt(stored) !== (await reference.storage(address, slot))) detail ??= `storage differs at ${short(slot)}`
			}
		}
		findings.push({
			scenario: scenario.name,
			subject: `${step.contract}.${step.fn ?? "constructor"}`,
			agrees: detail === undefined,
			completed: expected.success,
			...(detail ? { detail } : {}),
			...(blocker ? { blocker } : {}),
			opcodes: [...expected.opcodes],
		})
	}
	return findings
}

export type Report = {
	readonly target: Target
	readonly findings: readonly Finding[]
	/** A subject works only if every step that exercises it agrees with the reference. */
	readonly subjects: ReadonlyMap<string, boolean>
}

export const verify = async (
	target: Target,
	scenarios: readonly Scenario[],
	modes: readonly boolean[] = [true, false],
): Promise<Report> => {
	const findings: Finding[] = []
	for (const optimize of modes) {
		for (const scenario of scenarios) {
			// A fresh node per scenario keeps nonces, addresses and state independent.
			const devnet = await startDevnet(target)
			try {
				findings.push(...(await runScenario(scenario, devnet, optimize)))
			} finally {
				await devnet.close()
			}
		}
	}
	const subjects = new Map<string, boolean>()
	for (const f of findings) subjects.set(f.subject, (subjects.get(f.subject) ?? true) && f.agrees)
	// Nothing works on a contract that did not deploy, even where empty results happen to coincide.
	for (const [subject, ok] of subjects)
		subjects.set(subject, ok && subjects.get(`${subject.split(".")[0]}.constructor`) === true)
	return { target, findings, subjects }
}

/** Black-box probe: which opcodes does the running node execute rather than refuse? */
export const probeOpcodes = async (target: Target): Promise<ReadonlySet<number>> => {
	const devnet = await startDevnet(target)
	const supported = new Set<number>()
	try {
		for (let op = 0; op < 256; op++) {
			// Seven zero operands satisfy every instruction; an opcode the engine lacks is named in the error.
			const data = `0x${"6000".repeat(7)}${op.toString(16).padStart(2, "0")}`
			const { error } = await devnet.rpc("eth_call", [{ data }, "latest"])
			if (!error?.includes("Unsupported")) supported.add(op)
		}
	} finally {
		await devnet.close()
	}
	return supported
}

export type Milestone = { readonly add: readonly number[]; readonly unlocks: readonly string[]; readonly total: number }
/** Order missing opcodes by what they let a user run: always take the cheapest function still blocked. */
export const plan = (findings: readonly Finding[], supported: ReadonlySet<number>): Milestone[] => {
	const needs = new Map<string, Set<number>>()
	for (const f of findings) {
		const need = needs.get(f.subject) ?? new Set<number>()
		for (const op of f.opcodes) if (!supported.has(op)) need.add(op)
		needs.set(f.subject, need)
	}
	// A function is only reachable once its contract can be deployed.
	for (const [subject, need] of needs) {
		for (const op of needs.get(`${subject.split(".")[0]}.constructor`) ?? []) need.add(op)
	}
	const milestones: Milestone[] = []
	const have = new Set(supported)
	let total = 0
	while (needs.size > 0) {
		const missing = (need: ReadonlySet<number>) => [...need].filter((op) => !have.has(op))
		const add = [...needs.values()].map(missing).sort((a, b) => a.length - b.length)[0] as number[]
		for (const op of add) have.add(op)
		const unlocks = [...needs].filter(([, need]) => missing(need).length === 0).map(([subject]) => subject)
		for (const subject of unlocks) needs.delete(subject)
		total += unlocks.length
		milestones.push({ add: add.sort((a, b) => a - b), unlocks, total })
	}
	return milestones
}
