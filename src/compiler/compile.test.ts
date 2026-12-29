import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { compileSolidity, watchSolidity } from "./compile.js"
import { localRpcUrl } from "./deploy.js"

const options = { optimize: true, runs: 200, evmVersion: "cancun" }
const preamble = "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.0;\n"

it("compiles inline Solidity to creation bytecode, runtime bytecode and an ABI", async () => {
	const result = await compileSolidity({ inline: `${preamble} contract Counter { uint public count; }` }, options)
	expect(result.version).toMatch(/^0\.8\./)
	expect(result.diagnostics).toEqual([])
	expect(result.contracts).toEqual([
		{
			name: "Counter",
			abi: [expect.objectContaining({ name: "count" })],
			bytecode: expect.stringMatching(/^0x[0-9a-f]+$/),
			deployedBytecode: expect.stringMatching(/^0x[0-9a-f]+$/),
		},
	])
})

it("tracks local imports and refuses to read symlinks outside the project", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "chop-solidity-"))
	const root = await mkdtemp(join(scratch, "project-"))
	try {
		const entry = join(root, "Entry.sol")
		const dependency = join(root, "Base.sol")
		const base = `${preamble} contract Base {}`
		await writeFile(entry, `${preamble} import "./Base.sol"; contract Entry is Base {}`)
		await writeFile(dependency, base)
		const files = new Map()
		const result = await compileSolidity({ path: entry }, options, files)
		expect(result.contracts.map(({ name }) => name)).toEqual(["Entry"])
		expect(files.get(dependency)).toBe(base)

		const outside = join(scratch, "Outside.sol")
		await rm(dependency)
		await writeFile(outside, base)
		await symlink(outside, dependency)
		const denied = await compileSolidity({ path: entry }, options)
		expect(denied.contracts).toEqual([])
		expect(denied.diagnostics).toContainEqual(
			expect.objectContaining({
				severity: "error",
				formattedMessage: expect.stringContaining("Import is outside the source directory"),
			}),
		)
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
})

it("recompiles when a missing normalized import appears without editing the entry", async () => {
	const root = await mkdtemp(join(tmpdir(), "chop-solidity-watch-"))
	const entry = join(root, "Entry.sol")
	const dependency = join(root, "Base.sol")
	const base = `${preamble} contract Base {}`
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), 10_000)
	try {
		await writeFile(entry, `${preamble} import "./lib/../Base.sol"; contract Entry is Base {}`)
		let attempts = 0
		await watchSolidity(async (files) => {
			const result = await compileSolidity({ path: entry }, options, files)
			attempts++
			if (attempts === 1) {
				expect(result.contracts).toEqual([])
				expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: "error" }))
				expect(files.has(dependency)).toBe(true)
				expect(files.get(dependency)).toBeUndefined()
				await writeFile(dependency, base)
				return
			}
			expect(files.get(dependency)).toBe(base)
			expect(result.diagnostics).toEqual([])
			expect(result.contracts.map(({ name }) => name)).toEqual(["Entry"])
			controller.abort()
		}, controller.signal)
		expect(attempts).toBe(2)
	} finally {
		clearTimeout(timeout)
		controller.abort()
		await rm(root, { recursive: true, force: true })
	}
})

it("validates optimizer settings and deployment URLs", async () => {
	await expect(compileSolidity({ inline: "" }, { ...options, runs: -1 })).rejects.toThrow("Optimizer runs")
	expect(localRpcUrl("http://[::1]:8545/").hostname).toBe("[::1]")
	expect(() => localRpcUrl("https://example.com")).toThrow("loopback")
	expect(() => localRpcUrl("http://user:password@localhost:8545")).toThrow("loopback")
})

for (const failure of ["entry", "import"]) {
	it(`retries a transient ${failure} read after a failed poll and replacement`, async () => {
		const root = await mkdtemp(join(tmpdir(), "chop-watch-"))
		const path = join(root, "Entry.sol")
		const unavailable = failure === "entry" ? path : join(root, "Base.sol")
		const abort = new AbortController()
		let attempts = 0
		let polls = 0
		try {
			if (failure === "import") await writeFile(path, `${preamble} import "./Base.sol"; contract Entry is Base {}`)
			await mkdir(unavailable)
			await watchSolidity(
				async (files) => {
					attempts++
					const result = compileSolidity({ path }, options, files)
					if (attempts === 1) {
						if (failure === "entry") await expect(result).rejects.toThrow()
						else expect((await result).contracts).toEqual([])
						expect(files.has(unavailable)).toBe(true)
					} else {
						expect((await result).contracts[0]?.name).toBe("Entry")
						abort.abort()
					}
				},
				abort.signal,
				async () => {
					polls++
					if (polls === 1) return
					expect(polls).toBe(2)
					const replacement = join(root, "temp")
					await writeFile(replacement, `${preamble} contract ${failure === "entry" ? "Entry" : "Base"} {}`)
					await rm(unavailable, { recursive: true })
					await rename(replacement, unavailable)
				},
			)
			expect(attempts).toBe(2)
			expect(polls).toBe(2)
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
}
