import type { JsonRpcResponse } from "../node/fork/http-transport.js"

export const responseFor = (raw: unknown, id: number): JsonRpcResponse => {
	const obj = raw as JsonRpcResponse
	if (
		!obj ||
		typeof obj !== "object" ||
		Array.isArray(obj) ||
		obj.jsonrpc !== "2.0" ||
		obj.id !== id ||
		Object.hasOwn(obj, "result") === Object.hasOwn(obj, "error") ||
		("error" in obj && (!obj.error || !Number.isInteger(obj.error.code) || typeof obj.error.message !== "string"))
	) {
		throw new Error("Malformed JSON-RPC response")
	}
	return obj
}
