import { expect, it } from "vitest"
import { responseFor } from "./envelope.js"

const reply = { jsonrpc: "2.0", id: 7 }
const error = { code: -32000, message: "out of gas" }

it("accepts a result or an error for the matching request", () => {
	for (const body of [
		{ ...reply, result: null },
		{ ...reply, result: "0x1" },
		{ ...reply, error },
	]) {
		expect(responseFor(body, 7)).toBe(body)
	}
})

it("rejects a reply that is not one JSON-RPC response for the request", () => {
	for (const body of [
		null,
		"0x1",
		[{ ...reply, result: "0x1" }],
		{ id: 7, result: "0x1" },
		{ ...reply, id: 8, result: "0x1" },
		{ ...reply, id: "7", result: "0x1" },
		reply,
		{ ...reply, result: "0x1", error },
		{ ...reply, error: null },
		{ ...reply, error: { message: "no code" } },
		{ ...reply, error: { code: 1.5, message: "fractional code" } },
		{ ...reply, error: { code: -32000 } },
	]) {
		expect(() => responseFor(body, 7), JSON.stringify(body)).toThrow("Malformed JSON-RPC response")
	}
})
