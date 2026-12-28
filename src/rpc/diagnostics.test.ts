import { once } from "node:events"
import { request } from "node:http"
import { Effect, ManagedRuntime } from "effect"
import { expect, it, onTestFinished, vi } from "vitest"
import { TevmNode, TevmNodeService } from "../node/index.js"
import { type RpcCompletion, startRpcServer } from "./server.js"

const serve = async (onComplete: (event: RpcCompletion) => void | Promise<void>) => {
	const runtime = ManagedRuntime.make(TevmNode.LocalTest())
	onTestFinished(() => runtime.dispose())
	const node = await runtime.runPromise(TevmNodeService)
	const server = await Effect.runPromise(startRpcServer({ port: 0, onComplete }, node))
	onTestFinished(() => Effect.runPromise(server.close()))
	return `http://127.0.0.1:${server.port}/private-url`
}

const valid = { jsonrpc: "2.0", id: "private-id", method: "eth_chainId" }

it("counts RPC errors once per request without exposing request or response data", async () => {
	const events: RpcCompletion[] = []
	const url = await serve((event) => {
		events.push(event)
	})
	const invalid = { ...valid, method: "private-method", params: ["private-param"] }
	for (const body of [JSON.stringify([valid, invalid, null]), "private-body", "[]"]) {
		const response = await fetch(url, { method: "POST", headers: { Authorization: "private-header" }, body })
		expect(response.status).toBe(200)
		await response.json()
	}
	const error = { event: "rpc.complete", status: 200, outcome: "rpc_error", durationMs: expect.any(Number) }
	expect(events).toEqual([
		{ ...error, calls: 3, errors: 2 },
		{ ...error, calls: 0, errors: 1 },
		{ ...error, calls: 0, errors: 1 },
	])
	for (const event of events) expect(event.durationMs).toBeGreaterThanOrEqual(0)
})

it("records each HTTP rejection before RPC dispatch", async () => {
	const events: RpcCompletion[] = []
	const url = await serve((event) => {
		events.push(event)
	})
	await (await fetch(url)).text()
	await (await fetch(url, { method: "POST", headers: { Origin: "https://example.com" } })).text()
	await (await fetch(url, { method: "POST", body: " ".repeat(1024 * 1024 + 1) })).text()
	expect(events).toMatchObject(
		[405, 403, 413].map((status) => ({ status, outcome: "http_error", calls: 0, errors: 0 })),
	)
})

it("reports a disconnected client once without inventing an HTTP status", async () => {
	const events: RpcCompletion[] = []
	const url = await serve((event) => {
		events.push(event)
	})
	// Wait until the server has received the headers before aborting the upload.
	const req = request(url, { method: "POST", headers: { Expect: "100-continue", "Content-Length": "10" } })
	req.on("error", () => {}) // Destroying the client can cause ECONNRESET.
	await once(req, "continue")
	req.destroy()
	await vi.waitFor(() => expect(events).toMatchObject([{ status: null, outcome: "aborted", calls: 0, errors: 0 }]))
})

it("keeps serving after both synchronous and asynchronous observer failures", async () => {
	const observer = vi
		.fn()
		.mockImplementationOnce(() => {
			throw new Error("observer failed")
		})
		.mockRejectedValueOnce(new Error("sink failed"))
	const url = await serve(observer)
	for (let index = 0; index < 3; index++) {
		const response = await fetch(url, { method: "POST", body: JSON.stringify(valid) })
		expect(await response.json()).toEqual({ jsonrpc: "2.0", id: valid.id, result: "0x7a69" })
	}
	expect(observer).toHaveBeenCalledTimes(3)
	expect(observer).toHaveBeenCalledWith(expect.objectContaining({ outcome: "ok", calls: 1, errors: 0 }))
})
