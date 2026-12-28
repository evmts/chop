import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { VERSION } from "./version.js"

describe("VERSION", () => {
	it("matches package.json version", () => {
		const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
		expect(VERSION).toBe(manifest.version)
	})

	it("is a valid semver string", () => {
		expect(VERSION).toMatch(/^\d+\.\d+\.\d+/)
	})

	it("is not empty", () => {
		expect(VERSION.length).toBeGreaterThan(0)
	})
})
