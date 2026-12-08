/**
 * Skill metadata regression.
 *
 * `npx skills add evmts/chop` skips any SKILL.md whose frontmatter lacks `name`
 * or `description`, and then reports that the repository has no skills. This
 * test keeps both fields present and keeps the skill in the published package.
 */

import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const skill = readFileSync(resolve(root, "SKILL.md"), "utf8")

/** Read the top-level scalar fields of the YAML frontmatter block. */
const frontmatterScalars = (markdown: string): Map<string, string> => {
	const block = /^---\n([\s\S]*?)\n---\n/.exec(markdown)
	if (!block?.[1]) throw new Error("SKILL.md has no frontmatter block")
	const fields = new Map<string, string>()
	for (const line of block[1].split("\n")) {
		const field = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line)
		if (field?.[1]) fields.set(field[1], (field[2] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2"))
	}
	return fields
}

describe("SKILL.md frontmatter", () => {
	const fields = frontmatterScalars(skill)

	it("names the skill chop", () => {
		expect(fields.get("name")).toBe("chop")
	})

	it("carries the description that skill discovery requires", () => {
		const description = fields.get("description") ?? ""
		expect(description.length).toBeGreaterThanOrEqual(40)
		expect(description.length).toBeLessThanOrEqual(1024)
		expect(description).not.toMatch(/[<>]/)
		expect(description).toMatch(/\bUse\b/)
	})

	it("ships in the published package", () => {
		const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { files?: string[] }
		expect(manifest.files).toContain("SKILL.md")
	})
})
