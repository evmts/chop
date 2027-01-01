import { expect, test } from "bun:test"
import { outcomes } from "./run.js"

test("the original workflow announces completion regardless of failing tests or rejecting reviews", async () => {
	const results = await outcomes()
	expect(results.map((r) => r.summary)).toEqual(Array(3).fill("Sprint 1 complete. Project complete!"))
	expect(results.map((r) => r.calls)).toEqual([17, 17, 44])
})
