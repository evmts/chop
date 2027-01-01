// Compile with the solc-js that chop already bundles, and map a failing pc back to a source line.
import { readFileSync, realpathSync } from "node:fs"
import { dirname, relative, resolve, basename, isAbsolute } from "node:path"
import { chopRequire, hex, keccak256 } from "./evm.mjs"

let solc
const PANIC = { 0x01: "assertion failed", 0x11: "arithmetic overflow or underflow", 0x12: "division or modulo by zero",
	0x21: "invalid enum value", 0x22: "corrupt storage byte array", 0x31: "pop on empty array",
	0x32: "array index out of bounds", 0x41: "allocation too large", 0x51: "call to uninitialized function" }

/** Compile one entry file. Imports must resolve inside its directory. */
export const compile = (file, { optimize = true, runs = 200, evmVersion = "prague" } = {}) => {
	solc ??= chopRequire("solc")
	const root = realpathSync(dirname(resolve(file)))
	const sources = {}
	const load = (name) => {
		const path = realpathSync(resolve(root, name))
		const rel = relative(root, path)
		if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("import outside the source directory")
		return (sources[name] = readFileSync(path, "utf8"))
	}
	const entry = basename(file)
	const input = {
		language: "Solidity",
		sources: { [entry]: { content: load(entry) } },
		settings: {
			optimizer: { enabled: optimize, runs },
			evmVersion,
			outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.bytecode.sourceMap", "evm.bytecode.linkReferences",
				"evm.deployedBytecode.object", "evm.deployedBytecode.sourceMap", "evm.deployedBytecode.immutableReferences"] } },
		},
	}
	const out = JSON.parse(solc.compile(JSON.stringify(input), {
		import: (p) => { try { return { contents: load(p) } } catch (e) { return { error: e.message } } },
	}))
	const errors = (out.errors ?? []).filter((e) => e.severity === "error")
	if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"))
	const names = Object.entries(out.sources).reduce((m, [n, s]) => m.set(s.id, n), new Map())
	const list = []
	for (const [path, contracts] of Object.entries(out.contracts)) for (const [name, c] of Object.entries(contracts)) {
		if (!c.evm.bytecode.object) continue
		if (Object.keys(c.evm.bytecode.linkReferences ?? {}).length) throw new Error(`${name} needs library linking, which this prototype does not do`)
		const holes = Object.values(c.evm.deployedBytecode.immutableReferences ?? {}).flat()
		list.push({
			name, path, abi: c.abi, sources, names,
			init: Buffer.from(c.evm.bytecode.object, "hex"), initMap: c.evm.bytecode.sourceMap,
			runtime: Buffer.from(c.evm.deployedBytecode.object, "hex"), runtimeMap: c.evm.deployedBytecode.sourceMap, holes,
		})
	}
	return list
}

const matches = (a, site) => {
	if (site.isInit) return site.code.length >= a.init.length && a.init.equals(site.code.subarray(0, a.init.length))
	if (site.code.length !== a.runtime.length) return false
	const code = Buffer.from(site.code), want = Buffer.from(a.runtime)
	for (const { start, length } of a.holes) { code.fill(0, start, start + length); want.fill(0, start, start + length) }
	if (want[0] === 0x73) { code.fill(0, 1, 21); want.fill(0, 1, 21) } // library call protection
	return code.equals(want)
}

const instructionIndex = (code, pc) => {
	let i = 0
	for (let p = 0; p < pc; i++) p += code[p] >= 0x60 && code[p] <= 0x7f ? code[p] - 0x5e : 1
	return i
}

const decodeMap = (a, site) => {
	const cur = [0, 0, -1]
	return (site.isInit ? a.initMap : a.runtimeMap).split(";").map((e) => {
		e.split(":").slice(0, 3).forEach((v, k) => { if (v !== "") cur[k] = Number(v) })
		return [...cur]
	})
}
const within = (a, b) => a[2] === b[2] && a[0] >= b[0] && a[0] + a[1] <= b[0] + b[1]

/**
 * { contract, file, line, column, text, exact } for a call site or failing instruction.
 * `trail` lists earlier jumps in the failing frame, newest first. `token` is text the failing
 * statement must contain (revert message or error name). The optimizer shares revert blocks between
 * statements, so a location is `exact: false` when it could not be confirmed.
 */
export const locate = (artifacts, site, trail, token) => {
	const a = artifacts.find((x) => matches(x, site))
	if (!a) return undefined
	const map = decodeMap(a, site)
	const at = (pc) => { const r = map[instructionIndex(site.code, pc)]; return r && a.sources[a.names.get(r[2])] !== undefined ? r : undefined }
	const textOf = (r) => Buffer.from(a.sources[a.names.get(r[2])]).subarray(r[0], r[0] + r[1]).toString()
	const statement = (r) => !/^(abstract |contract|library|interface|function|constructor|modifier|receive|fallback)/.test(textOf(r))
	const here = at(site.pc)
	let range = here, exact = true
	if (trail) {
		const branches = trail.map(at).filter((r) => r && statement(r))
		const hit = token ? branches.find((r) => textOf(r).includes(token)) : branches[0]
		if (hit && !(here && within(here, hit))) {
			range = hit
			// A branch covers its whole body: narrow to the statement when only one mentions the token.
			const parts = token && textOf(hit).startsWith("if") ? textOf(hit).split(token) : []
			if (parts.length === 2) {
				const lead = parts[0].slice(0, Math.max(...[";", "{", ")"].map((c) => parts[0].lastIndexOf(c))) + 1)
				const skip = Buffer.byteLength(lead) + /^\s*/.exec(parts[0].slice(lead.length))[0].length
				range = [hit[0] + skip, hit[1] - skip, hit[2]]
			}
		}
		else if (!range) range = branches[0]
		exact = range !== undefined && (token ? textOf(range).includes(token) : range !== hit || !here)
	}
	if (!range) return { contract: a.name }
	const file = a.names.get(range[2]), source = a.sources[file]
	const before = Buffer.from(source).subarray(0, range[0]).toString().split("\n")
	return { contract: a.name, file, line: before.length, column: before.at(-1).length + 1, text: source.split("\n")[before.length - 1].trim(), exact }
}

/** Human wording for revert data. */
export const describeRevert = (artifacts, output) => {
	const d = Buffer.from(output)
	const sel = d.subarray(0, 4).toString("hex")
	if (d.length >= 68 && sel === "08c379a0") {
		const n = Number(BigInt(hex(d.subarray(36, 68))))
		if (n <= d.length - 68) return d.subarray(68, 68 + n).toString()
	}
	if (d.length === 36 && sel === "4e487b71") {
		const code = d[35]
		return `panic 0x${code.toString(16).padStart(2, "0")}: ${PANIC[code] ?? "unknown"}`
	}
	if (d.length >= 4) for (const a of artifacts) for (const e of a.abi) if (e.type === "error") {
		const sig = signature(e)
		if (Buffer.from(keccak256(Buffer.from(sig))).subarray(0, 4).toString("hex") === sel) return `${sig} ${hex(d.subarray(4))}`
	}
	return d.length ? hex(d) : ""
}
const typeOf = (p) => (p.type.startsWith("tuple") ? `(${p.components.map(typeOf).join(",")})${p.type.slice(5)}` : p.type)
export const signature = (e) => `${e.name}(${e.inputs.map(typeOf).join(",")})`

/** Text that must appear in the statement that produced this revert data, if any. */
const tokenOf = (artifacts, output) => {
	const d = Buffer.from(output)
	if (d.subarray(0, 4).toString("hex") === "4e487b71") return undefined
	const said = describeRevert(artifacts, output)
	return said === "" || said.startsWith("0x") ? undefined : said.split("(")[0] === said ? said : said.match(/^(\w+)\([^)]*\) 0x/)?.[1] ?? said
}

/** Multi-line explanation: reason, then the source call chain from innermost to outermost. */
export const explain = (artifacts, result) => {
	if (result.success) return ""
	const reason = describeRevert(artifacts, result.output)
	const nested = result.error === "revert" && result.failure && result.failure.reason !== "revert"
	const lines = [`${nested ? `revert after ${result.failure.reason} in a nested call` : result.error}${reason ? `: ${reason}` : ""}`]
	;(result.failure?.sites ?? []).toReversed().forEach((s, i) => {
		const l = i ? locate(artifacts, s) : locate(artifacts, s, result.failure.trail, tokenOf(artifacts, result.output))
		lines.push(l?.line ? `  at ${l.contract} (${l.file}:${l.line}:${l.column})${l.exact ? "" : " [approximate]"}  ${l.text}` : `  at ${l?.contract ?? s.address} pc ${s.pc}`)
	})
	return lines.join("\n")
}
