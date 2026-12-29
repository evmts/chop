import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { VERSION } from "../../cli/version.js"

const script = fileURLToPath(new URL("../../../tests/dashboard-frames.mjs", import.meta.url))
const frames = z
	.object({
		loading: z.string(),
		wide: z.string(),
		short: z.string(),
		narrow: z.string(),
		small: z.string(),
		tiny: z.string(),
		restored: z.string(),
		history: z.string(),
		empty: z.string(),
		late: z.string(),
	})
	.parse(JSON.parse(execFileSync("bun", [script], { encoding: "utf8", timeout: 15_000 })))

const status = (frame: string) => frame.trimEnd().split("\n").at(-1)
const panels = ["Chain Info", "Recent Blocks", "Recent Transactions", "Accounts"]

describe("Dashboard rendered frames", () => {
	it("shows all four panels and the actual chain and block fields", () => {
		for (const label of panels) expect(frames.wide).toContain(label)
		expect(frames.wide).toMatch(/Chain ID: +99/)
		expect(frames.wide).toMatch(/Block: +#19000000/)
		expect(frames.wide).toMatch(/Gas Price: +30\.00 gwei/)
		expect(frames.wide).toMatch(/Base Fee: +30\.00 gwei/)
		expect(frames.wide).toContain(`chop/${VERSION}`)
		expect(frames.wide).toMatch(/Mining: +manual/)
		expect(frames.wide).toMatch(/#19000000 +\d+s ago +2 +42\.0K/)
	})

	it("distinguishes contract creation from a transfer, including sender and value", () => {
		expect(frames.wide).toMatch(/0xcccc\.\.\.cccc +0x1111\.\.\.1111 +CREATE +0 ETH/)
		expect(frames.wide).toMatch(/0xabab\.\.\.abab +0x1212\.\.\.1212 +0x2222\.\.\.2222 +1\.00 ETH/)
	})

	it.each(["wide", "short", "narrow"] as const)(
		"keeps all ten accounts in order and newest transaction first (%s)",
		(size) => {
			const frame = frames[size]
			const accounts = Array.from(frame.matchAll(/(0x3\d3\d)\.\.\.3\d3\d +10,000\.00 ETH/g), (match) => match[1])
			expect(accounts).toEqual(Array.from({ length: 10 }, (_, i) => `0x3${i}3${i}`))
			expect(frame).toMatch(/0xcccc[^\n│]*CREATE +0 ETH\b[^\n]*\n[^\n]*0xabab[^\n│]*1\.00 ETH/)
		},
	)

	it("keeps all labels, chain identity and gas visible at 80 columns", () => {
		const tabs = frames.narrow.split("\n")[0]
		for (let i = 1; i <= 9; i++) expect(tabs).toContain(`${i}:`)
		expect(tabs).toMatch(/2:Hist.*4:Accts.*9:Compile/)
		for (const label of panels) expect(frames.narrow).toContain(label)
		expect(frames.narrow).toMatch(/Chain ID: +99/)
		expect(frames.narrow).toMatch(/Gas Price: +30\.00 gwei/)
		expect(frames.narrow).toContain(`chop/${VERSION}`)
	})

	it("shows the newest records and a count when space runs out, then restores the full frame", () => {
		expect(frames.small).toContain("CREATE")
		expect(frames.small).toContain("10,000.00 ETH")
		expect(frames.small).toContain("8 of 10")
		expect(frames.small.match(/10,000\.00 ETH/g)).toHaveLength(8)
		expect(frames.restored).toBe(frames.wide)
	})

	it("stacks the panels and keeps the chain, newest records and help visible at 40 columns", () => {
		for (const label of panels) expect(frames.tiny).toContain(label)
		expect(frames.tiny).toMatch(/Chain ID: +99/)
		expect(frames.tiny).toMatch(/0xcccc.*CREATE +0 ETH/)
		expect(frames.tiny).toMatch(/0x3030\.\.\.3030 +10,000\.00 ETH/)
		expect(status(frames.tiny)).toMatch(/99.*#19000000.*\?=help/)
	})

	it("never substitutes sample values while waiting, or overwrites newer data with a late result", () => {
		expect(status(frames.loading)).toContain("Chain data unavailable")
		expect(status(frames.loading)).not.toMatch(/31337|#0|0 accounts/)
		expect(frames.late).toBe(frames.empty)
	})

	it("tracks the same chain, head, gas and account count on load and after tab return", () => {
		expect(status(frames.narrow)).toMatch(/99.*#19000000.*30\.00 gwei.*10 accounts.*\?=help/)
		expect(frames.history).toContain("Call History (0)")
		expect(status(frames.empty)).toMatch(/99.*#0\b.*0 ETH.*0 accounts.*\?=help/)
	})

	it("clears previous rows when reset to genesis", () => {
		expect(frames.empty).toMatch(/Block: +#0\b/)
		expect(frames.empty).toMatch(/Gas Price: +0 ETH/)
		expect(frames.empty).not.toMatch(/#19000000|42\.0K|CREATE|0x|10,000|30\.00 gwei/)
		for (const label of panels) expect(frames.empty).toContain(label)
	})
})
