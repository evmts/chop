import type { ChildProcess } from "node:child_process"
import { EventEmitter } from "node:events"
import { expect, it, vi } from "vitest"
import { awaitPort } from "./test-helpers.js"

it("waits for a complete port line and clears startup timers on success and failure", async () => {
	vi.useFakeTimers()
	try {
		const stdout = new EventEmitter()
		const child = Object.assign(new EventEmitter(), { stdout }) as unknown as ChildProcess
		const ready = awaitPort(child, 1000)
		for (const chunk of ["hello\nPO", "RT:8", "545\r", "\n"]) stdout.emit("data", Buffer.from(chunk))
		expect((await ready).port).toBe(8545)
		expect(vi.getTimerCount()).toBe(0)
		const failed = awaitPort(child, 1000)
		child.emit("error", new Error("spawn failed"))
		await expect(failed).rejects.toThrow("spawn failed")
		expect(vi.getTimerCount()).toBe(0)
	} finally {
		vi.useRealTimers()
	}
})
