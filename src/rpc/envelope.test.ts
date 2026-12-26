import { expect, it } from "vitest"
import { batchFor, responseFor } from "./envelope.js"

const ok = (id: number) => ({ jsonrpc: "2.0", id, result: null })

it("correlates each response exactly once", () => {
	expect(batchFor([ok(8), ok(7)], 7, 2)).toEqual([ok(7), ok(8)])
	for (const invalid of [[ok(7)], [ok(7), ok(7)], [ok(7), ok(9)], {}]) {
		expect(() => batchFor(invalid, 7, 2)).toThrow()
	}
	for (const invalid of [ok(2), { id: 1, jsonrpc: "2.0" }, { ...ok(1), error: { code: 3, message: "revert" } }]) {
		expect(() => responseFor(invalid, 1)).toThrow()
	}
})
