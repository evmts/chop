// Checks that every planned CREATE2 address still matches release.lock.json.
//   gate.mjs           report, exit 1 on any difference
//   gate.mjs --plan    same check, then print the factory transactions as JSON
//   gate.mjs --update  accept the computed addresses into release.lock.json
import { execFile } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"

const FORKS = ["paris", "shanghai", "cancun", "prague"]
const INTRODUCED_IN = {
	PUSH0: "shanghai",
	BLOBBASEFEE: "cancun",
	BLOBHASH: "cancun",
	MCOPY: "cancun",
	TLOAD: "cancun",
	TSTORE: "cancun",
}

const here = import.meta.dirname
const lockPath = join(here, "release.lock.json")
const execute = promisify(execFile)

class GateError extends Error {}

const chop = async (...args) => {
	try {
		const { stdout } = await execute("chop", args, { maxBuffer: 64 * 1024 * 1024 })
		return JSON.parse(stdout)
	} catch (error) {
		if (error.code === "ENOENT") {
			throw new GateError("chop is not on PATH. Run npm run setup once, then npm run gate.")
		}
		// chop prints its message first and an Effect trace starting with [hh:mm:ss] after it.
		const message = error.stderr?.split(/^\[\d\d:/m)[0].trim() || error.message
		throw new GateError(`chop ${args[0]} failed: ${message}`)
	}
}
const value = async (...args) => (await chop(...args)).result

const requireFork = (label, fork) => {
	if (!FORKS.includes(fork)) throw new GateError(`${label} must be one of ${FORKS.join(", ")}, got ${fork}`)
}

const requireChecksummed = async (label, address) => {
	const expected = await value("to-check-sum-address", address, "--json")
	if (address !== expected) throw new GateError(`${label} is ${address}, but its checksummed form is ${expected}`)
}

// abi-encode pads a truncated address and reads any bool except "true" and "1" as false. Reject both here.
const requireExact = async (label, type, arg) => {
	let items = [arg]
	if (type.endsWith("]")) {
		try {
			items = [].concat(JSON.parse(arg))
		} catch {
			return // abi-encode reports malformed arrays itself.
		}
	}
	for (const item of items.map(String)) {
		if (type.startsWith("address")) await requireChecksummed(label, item)
		if (type.startsWith("bool") && item !== "true" && item !== "false") {
			throw new GateError(`${label} is ${item}, but a bool must be true or false`)
		}
	}
}

const compile = async ({ name, source }, { evmVersion, optimizerRuns }) => {
	const output = await chop(
		"compile", join(here, source), "--contract", name, "--format", "json",
		"--optimize", "--optimizer-runs", String(optimizerRuns), "--evm-version", evmVersion,
	)
	const [{ abi, bytecode }] = output.contracts
	if (!/^0x([0-9a-f]{2})+$/.test(bytecode)) {
		throw new GateError(`${name} has no deployable bytecode. Is it abstract, or does it need library linking?`)
	}
	return {
		solc: output.version.split("+")[0],
		inputs: abi.find(({ type }) => type === "constructor")?.inputs ?? [],
		bytecode,
	}
}

const opcodesOf = async (bytecode) => {
	// The CBOR metadata at the end is data. Its last two bytes hold its length.
	const metadataBytes = Number.parseInt(bytecode.slice(-4), 16) + 2
	const listing = await value("disassemble", bytecode.slice(0, -2 * metadataBytes), "--json")
	return [...new Set(listing.map(({ name }) => name))]
}

const resolveArgs = async ({ name, args }, inputs, addresses) => {
	if (args.length !== inputs.length) {
		throw new GateError(`${name} takes ${inputs.length} constructor arguments, release.json has ${args.length}`)
	}
	return Promise.all(
		args.map(async (arg, index) => {
			const label = `${name}.${inputs[index].name}`
			if (typeof arg !== "string") throw new GateError(`${label} must be a string: "${arg}"`)
			if (arg.startsWith("@")) {
				const address = addresses.get(arg.slice(1))
				if (!address) throw new GateError(`${name} uses ${arg}, which must be listed before it in release.json`)
				return address
			}
			await requireExact(label, inputs[index].type, arg)
			return arg
		}),
	)
}

const build = async (release) => {
	const { compiler, factory, targets, contracts } = release
	requireFork("compiler.evmVersion", compiler.evmVersion)
	for (const { name, evm } of targets) requireFork(`the evm of ${name}`, evm)
	await requireChecksummed("factory", factory)

	const compiled = await Promise.all(contracts.map((contract) => compile(contract, compiler)))
	const addresses = new Map()
	const built = []
	for (const [index, contract] of contracts.entries()) {
		const { inputs, bytecode } = compiled[index]
		const args = await resolveArgs(contract, inputs, addresses)
		const signature = `constructor(${inputs.map(({ type }) => type).join(",")})`
		const [encoded, salt] = await Promise.all([
			value("abi-encode", "--json", signature, "--", ...args),
			value("keccak", "--json", "--", contract.saltLabel),
		])
		const initCode = bytecode + encoded.slice(2)
		const [address, creationCodeHash, opcodes] = await Promise.all([
			value("create2", "--deployer", factory, "--salt", salt, "--init-code", initCode, "--json"),
			value("keccak", bytecode, "--json"),
			opcodesOf(bytecode),
		])
		addresses.set(contract.name, address)
		built.push({
			name: contract.name,
			opcodes,
			transaction: { contract: contract.name, creates: address, to: factory, value: "0x0", data: salt + initCode.slice(2) },
			locked: {
				address,
				salt,
				constructorArgs: Object.fromEntries(inputs.map((input, i) => [input.name || `arg${i}`, args[i]])),
				creationCodeHash,
			},
		})
	}
	return {
		built,
		lock: {
			compiler: { solc: compiled[0].solc, ...compiler },
			factory,
			contracts: Object.fromEntries(built.map(({ name, locked }) => [name, locked])),
		},
	}
}

const findBlocked = (targets, built) =>
	targets.flatMap(({ name, evm }) => {
		const tooNew = (opcode) => FORKS.indexOf(INTRODUCED_IN[opcode]) > FORKS.indexOf(evm)
		const uses = built
			.map((contract) => [contract.name, contract.opcodes.filter(tooNew).sort()])
			.filter(([, opcodes]) => opcodes.length > 0)
			.map(([contract, opcodes]) => `${contract} uses ${opcodes.join(", ")}`)
		return uses.length === 0 ? [] : [`${name} runs ${evm}, but ${uses.join(" and ")}`]
	})

const changedSettings = (before, after) =>
	[
		...Object.keys(after.compiler).map((key) => [`compiler.${key}`, before.compiler[key], after.compiler[key]]),
		["factory", before.factory, after.factory],
	].filter(([, was, is]) => was !== is)

const reasonsFor = (before, after) => {
	const reasons = []
	if (before.creationCodeHash !== after.creationCodeHash) reasons.push("creation code changed")
	if (before.salt !== after.salt) reasons.push("saltLabel changed")
	for (const key of new Set([...Object.keys(before.constructorArgs), ...Object.keys(after.constructorArgs)])) {
		const [was, is] = [before.constructorArgs[key], after.constructorArgs[key]]
		if (was !== is) reasons.push(`${key}: ${was} -> ${is}`)
	}
	return reasons
}

const compare = (before, after, settings) => {
	const lines = settings.map(([key, was, is]) => `CHANGED ${key}: ${was} -> ${is}`)
	for (const [name, now] of Object.entries(after.contracts)) {
		const was = before.contracts[name]
		if (!was) {
			lines.push(`NEW     ${name} ${now.address} is not in release.lock.json`)
		} else if (JSON.stringify(was) !== JSON.stringify(now)) {
			const reasons = reasonsFor(was, now)
			if (reasons.length === 0 && settings.length === 0) {
				reasons.push("same inputs, different result: the lock was edited by hand or chop itself changed")
			}
			lines.push(
				`MOVED   ${name}`,
				`        locked   ${was.address}`,
				`        computed ${now.address}`,
				...reasons.map((reason) => `        because  ${reason}`),
			)
		}
	}
	for (const [name, { address }] of Object.entries(before.contracts)) {
		if (!after.contracts[name]) lines.push(`GONE    ${name} is locked at ${address} but missing from release.json`)
	}
	return lines
}

const fixesFor = (settings, blocked, targets) => {
	const accept = "npm run gate -- --update, then commit the release.lock.json diff."
	const fixes = settings
		.filter(([key]) => !(key === "compiler.evmVersion" && blocked.length > 0))
		.map(([key, was]) =>
			key === "compiler.solc" ? "Reinstall the pinned compiler with npm run setup." : `Set ${key} back to ${was} in release.json.`,
		)
	if (blocked.length > 0) {
		const oldest = FORKS.find((fork) => targets.some(({ evm }) => evm === fork))
		fixes.push(`Set compiler.evmVersion to ${oldest} in release.json. --update refuses while a target is blocked.`)
	} else {
		fixes.push(settings.length > 0 ? `To keep the new settings instead: ${accept}` : `Undo the change. If the move is intended: ${accept}`)
	}
	return fixes
}

const main = async (flags) => {
	const unknown = flags.find((flag) => !["--plan", "--update"].includes(flag))
	if (unknown || flags.length > 1) throw new GateError("Usage: gate.mjs [--plan | --update]")
	const [mode] = flags

	const release = JSON.parse(readFileSync(join(here, "release.json"), "utf8"))
	const { built, lock } = await build(release)
	const blocked = findBlocked(release.targets, built)
	const blockedLines = blocked.map((line) => `BLOCKED ${line}`)

	if (mode === "--update") {
		if (blocked.length > 0) {
			const fixes = fixesFor([], blocked, release.targets).map((fix) => `fix     ${fix}`)
			throw new GateError([...blockedLines, "FAILED  release.lock.json was not changed", ...fixes].join("\n"))
		}
		writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
		for (const { name, locked } of built) console.log(`locked  ${name} ${locked.address}`)
		return
	}

	if (!existsSync(lockPath)) throw new GateError("release.lock.json is missing. Create it with npm run gate -- --update.")
	const before = JSON.parse(readFileSync(lockPath, "utf8"))
	const settings = changedSettings(before, lock)
	const problems = [...compare(before, lock, settings), ...blockedLines]
	if (problems.length > 0) {
		const fixes = fixesFor(settings, blocked, release.targets).map((fix) => `fix     ${fix}`)
		throw new GateError([...problems, "FAILED  do not deploy this release", ...fixes].join("\n"))
	}
	if (mode === "--plan") {
		console.log(JSON.stringify(built.map(({ transaction }) => transaction), null, 2))
		return
	}
	for (const { name, locked } of built) console.log(`ok      ${name} ${locked.address}`)
	for (const { name, evm } of release.targets) console.log(`ok      ${name} (${evm}) runs every opcode used`)
	const { solc, evmVersion, optimizerRuns } = lock.compiler
	console.log(`PASSED  ${built.length} addresses match (solc ${solc}, ${evmVersion}, ${optimizerRuns} optimizer runs)`)
}

main(process.argv.slice(2)).catch((error) => {
	if (!(error instanceof GateError)) throw error
	console.error(error.message)
	process.exitCode = 1
})
