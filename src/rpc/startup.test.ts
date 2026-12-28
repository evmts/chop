import { Effect } from "effect"
import { expect, it } from "vitest"
import type { TevmNodeShape } from "../node/index.js"
import { startRpcServer } from "./server.js"

// Binding a port never dispatches a request to the node.
const node = {} as TevmNodeShape

it("reports an occupied port and accepts a retry after release", async () => {
	const held = await Effect.runPromise(startRpcServer({ port: 0 }, node))
	const start = startRpcServer({ port: held.port }, node)
	try {
		const result = await Effect.runPromise(Effect.either(start))
		if (result._tag === "Right") await Effect.runPromise(result.right.close())
		expect(result).toMatchObject({ _tag: "Left", left: { code: "EADDRINUSE" } })
	} finally {
		await Effect.runPromise(held.close())
	}

	const retried = await Effect.runPromise(start)
	try {
		expect(retried.port).toBe(held.port)
	} finally {
		await Effect.runPromise(retried.close())
	}
})

it("returns invalid listen options as a startup failure", async () => {
	const result = await Effect.runPromise(Effect.either(startRpcServer({ port: -1 }, node)))
	expect(result).toMatchObject({ _tag: "Left", left: { code: "ERR_SOCKET_BAD_PORT" } })
})
