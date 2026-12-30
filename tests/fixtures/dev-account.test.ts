import { describe, expect, it } from "vitest"
import { devAccount, firstRpcAccount } from "./dev-account.js"

describe("devAccount", () => {
	const first = { address: "first", privateKey: "never display the fixture" }
	const second = { address: "second", privateKey: "test marker" }

	it("returns the requested account by identity", () => {
		const node = { accounts: [first, second] }
		expect(devAccount(node, 0)).toBe(first)
		expect(devAccount(node, 1)).toBe(second)
	})

	it("reports a missing account even for an empty node", () => {
		expect(() => devAccount({ accounts: [] }, 0)).toThrowError(/^Missing development account at index 0 \(count 0\)$/)
	})

	it("identifies the index and count without exposing the account", () => {
		expect(() => devAccount({ accounts: [first] }, 1)).toThrowError(
			/^Missing development account at index 1 \(count 1\)$/,
		)
	})
})

describe("firstRpcAccount", () => {
	const first = "0x1111111111111111111111111111111111111111"
	const next = "0x2222222222222222222222222222222222222222"

	it("preserves account order", () => {
		expect(firstRpcAccount([first, next])).toBe(first)
	})

	it("rejects non-array responses without exposing their contents", () => {
		for (const result of [undefined, null, { error: "test marker" }, first]) {
			expect(() => firstRpcAccount(result)).toThrowError(/^Expected an eth_accounts array$/)
		}
	})

	it("rejects a missing or malformed first address even if a later entry is valid", () => {
		for (const result of [[], [null], [123], ["0x01", next], [`${first}0`], [`${first.slice(0, -1)}g`]]) {
			expect(() => firstRpcAccount(result)).toThrowError(/^Expected an Ethereum address at eth_accounts\[0\]$/)
		}
	})
})
