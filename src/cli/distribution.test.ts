import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

it("aggregates both golden mismatches even when the first command fails", () => {
	const root = mkdtempSync(join(tmpdir(), "chop-goldens-"))
	try {
		const script = join(root, "scripts/test-golden.sh")
		mkdirSync(join(root, "scripts"))
		mkdirSync(join(root, "tests/golden"), { recursive: true })
		copyFileSync("scripts/test-golden.sh", script)
		for (const name of ["cli-help", "cli-abi-encode"])
			writeFileSync(join(root, `tests/golden/${name}.txt`), "expected\n")
		writeFileSync(join(root, "bun"), '#!/bin/sh\necho actual\nif [ "$3" = --help ]; then exit 7; fi\n', { mode: 0o755 })
		const result = spawnSync("bash", [script], { encoding: "utf8", env: { PATH: `${root}:/usr/bin:/bin` } })
		expect(result.status).toBe(1)
		expect(result.stdout).toContain("command status 7")
		expect(result.stdout).toContain("Results: 0 passed, 2 failed")
		expect(result.stdout).toContain("  - cli-help\n  - cli-abi-encode")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("documents the automatic release job and its stable and prerelease tags", () => {
	const workflow = readFileSync(".github/workflows/release.yml", "utf8")
	const guide = readFileSync("RELEASE_GUIDE.md", "utf8")
	expect(workflow).toMatch(/publish:\s+needs: release/)
	expect(workflow).toContain('npm publish "./$archive" --tag "$tag"')
	// Exercise only the two expected distribution-tag assignments, never the publication step.
	const assignments = 'tag=latest\nif [[ "$version" == *-* ]]; then tag=next; fi'
	expect(
		workflow
			.split("\n")
			.map((line) => line.trim())
			.join("\n"),
	).toContain(assignments)
	for (const [version, tag] of [
		["1.0.0", "latest"],
		["1.1.0-beta.1", "next"],
	] as const) {
		const result = spawnSync("bash", ["-c", `${assignments}\necho "$tag"`], { env: { version }, encoding: "utf8" })
		expect(result.stdout.trim()).toBe(tag)
		expect(guide).toContain(tag)
	}
})

it("starts the interactive command and dismisses help before quitting the demo", () => {
	const tape = readFileSync("demos/tui-navigation.tape", "utf8")
	expect(tape).toMatch(/Type "bun run bin\/chop.ts"\s+Enter[\s\S]*Type "2"[\s\S]*Type "\?"[\s\S]*Escape[\s\S]*Type "q"/)
})
