import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import solc from "solc"

export const root = fileURLToPath(new URL("..", import.meta.url))
export const binary = process.env.CHOPCERT ?? `${root}lean/.lake/build/bin/chopcert`

export function lean(command, lines, bin = binary) {
	const run = spawnSync(bin, command ? [command] : [], { input: lines.map((l) => `${l}\n`).join(""), encoding: "utf8", maxBuffer: 1 << 30 })
	if (run.error) throw run.error
	if (run.status !== 0) throw new Error(run.stderr)
	return run.stdout.split("\n").filter((l) => l !== "")
}

export function compile(name) {
	const file = `${name}.sol`
	const input = {
		language: "Solidity",
		sources: { [file]: { content: readFileSync(`${root}contracts/${file}`, "utf8") } },
		settings: {
			evmVersion: "prague",
			optimizer: { enabled: true, runs: 200 },
			outputSelection: { "*": { "*": ["evm.deployedBytecode.object", "evm.methodIdentifiers"] } },
		},
	}
	const out = JSON.parse(solc.compile(JSON.stringify(input)))
	const errors = (out.errors ?? []).filter((e) => e.severity === "error")
	if (errors.length) throw new Error(errors[0].formattedMessage)
	const { evm } = out.contracts[file][name]
	return { code: evm.deployedBytecode.object, methods: evm.methodIdentifiers }
}

/** xorshift32: failures reproduce from the seed alone. */
export function prng(seed) {
	let state = seed
	return (limit) => {
		state ^= state << 13
		state ^= state >>> 17
		state ^= state << 5
		return (state >>> 0) % limit
	}
}
