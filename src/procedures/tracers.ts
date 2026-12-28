// Reads the tracer options of the debug methods and reports traces in the format that Geth uses.

import { Effect } from "effect"
import { type CallFrame, EXECUTION_REVERTED } from "../evm/call-tracer.js"
import { bytesToBigint, bytesToHex } from "../evm/conversions.js"
import type { AccountState, TouchedAccount, TracedExecution } from "../handlers/index.js"
import { InvalidParamsError } from "./errors.js"
import { bigintToHex } from "./eth.js"

/** Turns an execution into the result of one tracer. */
export type Report = (execution: TracedExecution) => Record<string, unknown>

type Flags = Readonly<Record<string, boolean>>

const ERROR_SELECTOR = "0x08c379a0"
const PANIC_SELECTOR = "0x4e487b71"

/** Reasons that Solidity gives for a panic. */
const PANICS: Record<string, string> = {
	"0": "generic panic",
	"1": "assert(false)",
	"17": "arithmetic underflow or overflow",
	"18": "division or modulo by zero",
	"33": "enum overflow",
	"34": "invalid encoded storage byte array accessed",
	"49": "out-of-bounds array access; popping on an empty array",
	"50": "out-of-bounds access of an array or bytesN",
	"65": "out of memory",
	"81": "uninitialized function",
}

/** Text of a Solidity Error(string) or Panic(uint256). */
const revertReason = (output: Uint8Array): string | undefined => {
	const selector = bytesToHex(output.slice(0, 4))
	const word = (index: number) => bytesToBigint(output.slice(4 + index * 32, 36 + index * 32))
	if (selector === PANIC_SELECTOR && output.length === 36) {
		return PANICS[String(word(0))] ?? `unknown panic code: ${bigintToHex(word(0))}`
	}
	if (selector !== ERROR_SELECTOR || output.length < 68 || word(0) !== 32n) return undefined
	const size = word(1)
	if (size > BigInt(output.length - 68)) return undefined
	return new TextDecoder().decode(output.slice(68, 68 + Number(size)))
}

/** Fields of a frame other than its subcalls and logs. */
const frameFields = ({ type, from, to, value, gas, gasUsed, input, output, error }: CallFrame) => {
	const reason = error === EXECUTION_REVERTED ? revertReason(output) : undefined
	return {
		type,
		from,
		...(to === undefined ? {} : { to }),
		...(value === undefined ? {} : { value: bigintToHex(value) }),
		gas: bigintToHex(gas),
		gasUsed: bigintToHex(gasUsed),
		input: bytesToHex(input),
		...(output.length === 0 ? {} : { output: bytesToHex(output) }),
		...(error === undefined ? {} : { error }),
		...(reason === undefined ? {} : { revertReason: reason }),
	}
}

const callTracer =
	({ onlyTopCall, withLog }: Flags): Report =>
	({ call, firstLog }) => {
		let logIndex = firstLog
		const report = (frame: CallFrame): Record<string, unknown> => {
			const calls: unknown[] = []
			const logs: unknown[] = []
			// Indexes follow the order of emission, in which the logs of a subcall come between those around it.
			for (let position = 0; position <= frame.calls.length; position++) {
				for (const log of frame.logs.filter((log) => log.position === position)) {
					logs.push({
						address: bytesToHex(log.address),
						topics: log.topics.map(bytesToHex),
						data: bytesToHex(log.data),
						index: bigintToHex(BigInt(logIndex++)),
						position: bigintToHex(BigInt(onlyTopCall ? 0 : position)),
					})
				}
				const child = frame.calls[position]
				if (child) calls.push(report(child))
			}
			return {
				...frameFields(frame),
				...(calls.length === 0 || onlyTopCall ? {} : { calls }),
				...(logs.length === 0 || !withLog ? {} : { logs }),
			}
		}
		return report(call)
	}

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`

const isEmpty = ({ nonce, balance, code }: AccountState) => nonce === 0n && balance === 0n && code.length === 0

/** Fields other than the balance appear only when they are set. */
const account = ({ nonce, balance, code }: AccountState, slots: Iterable<[string, bigint]>, flags: Flags) => {
	const storage = Object.fromEntries([...slots].map(([slot, value]) => [slot, word(value)]))
	return {
		balance: bigintToHex(balance),
		...(nonce === 0n ? {} : { nonce: Number(nonce) }),
		...(code.length === 0 || flags.disableCode ? {} : { code: bytesToHex(code) }),
		...(Object.keys(storage).length === 0 || flags.disableStorage ? {} : { storage }),
	}
}

/** What changed in an account: its earlier state and its new values. Nothing when it stayed the same. */
const difference = ({ before, after }: TouchedAccount, flags: Flags) => {
	const slots = [...after.storage.keys(), ...before.storage.keys()].filter(
		(slot, index, all) =>
			all.indexOf(slot) === index && (before.storage.get(slot) ?? 0n) !== (after.storage.get(slot) ?? 0n),
	)
	const changed = (storage: ReadonlyMap<string, bigint>) =>
		slots.flatMap((slot): [string, bigint][] => {
			const value = storage.get(slot) ?? 0n
			return value === 0n ? [] : [[slot, value]]
		})
	const { balance, nonce, code, storage } = account(after, changed(after.storage), flags)
	const sameCode = bytesToHex(before.code) === bytesToHex(after.code)
	const same = before.balance === after.balance && before.nonce === after.nonce && sameCode
	if (same && slots.length === 0) return {}
	return {
		...(isEmpty(before) && !flags.includeEmpty ? {} : { pre: account(before, changed(before.storage), flags) }),
		...(isEmpty(after)
			? {}
			: {
					post: {
						...(before.balance === after.balance ? {} : { balance }),
						...(before.nonce === after.nonce ? {} : { nonce }),
						...(sameCode || code === undefined ? {} : { code }),
						...(storage === undefined ? {} : { storage }),
					},
				}),
	}
}

const prestateTracer =
	(flags: Flags): Report =>
	({ accounts }) => {
		if (!flags.diffMode) {
			return Object.fromEntries(
				[...accounts]
					.filter(([, { before }]) => flags.includeEmpty || !isEmpty(before))
					.map(([address, { before }]) => [address, account(before, before.storage, flags)]),
			)
		}
		const pre: Record<string, unknown> = {}
		const post: Record<string, unknown> = {}
		for (const [address, touched] of accounts) {
			const changed = difference(touched, flags)
			if (changed.pre) pre[address] = changed.pre
			if (changed.post) post[address] = changed.post
		}
		return { pre, post }
	}

const TRACERS: Record<string, { readonly flags: readonly string[]; readonly report: (flags: Flags) => Report }> = {
	callTracer: { flags: ["onlyTopCall", "withLog"], report: callTracer },
	prestateTracer: { flags: ["diffMode", "disableCode", "disableStorage", "includeEmpty"], report: prestateTracer },
}

/** Read `tracer` and `tracerConfig`. Nothing selects the default tracer, which lists every step. */
export const tracerParam = (options: unknown): Effect.Effect<Report | undefined, InvalidParamsError> =>
	Effect.gen(function* () {
		const invalid = (message: string) => Effect.fail(new InvalidParamsError({ message }))
		const { tracer, tracerConfig } = (options ?? {}) as Record<string, unknown>
		if (tracer == null || tracer === "") return undefined
		const found = typeof tracer === "string" && Object.hasOwn(TRACERS, tracer) ? TRACERS[tracer] : undefined
		if (!found) return yield* invalid(`Tracer is not supported. Use ${Object.keys(TRACERS).join(" or ")}, or none`)
		if (tracerConfig == null) return found.report({})
		if (typeof tracerConfig !== "object" || Array.isArray(tracerConfig)) {
			return yield* invalid("tracerConfig must be an object")
		}
		for (const [name, flag] of Object.entries(tracerConfig)) {
			if (!found.flags.includes(name)) return yield* invalid(`${tracer} does not support the option ${name}`)
			if (typeof flag !== "boolean") return yield* invalid(`${name} must be true or false`)
		}
		return found.report(tracerConfig as Flags)
	})
