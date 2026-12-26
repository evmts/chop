/**
 * Shared test helpers for CLI E2E tests.
 *
 * Provides a `runCli` helper that executes chop commands
 * via child_process and captures stdout/stderr/exitCode,
 * plus `startTestServer` to launch a background RPC server
 * for true end-to-end CLI testing.
 */

import { type ChildProcess, exec, spawn } from "node:child_process"

/**
 * Run the chop CLI with the given arguments and capture output.
 *
 * @param args - CLI arguments string (e.g. "keccak 'hello'")
 * @returns Object with stdout, stderr, and exitCode
 */
export function runCli(args: string): Promise<{
	stdout: string
	stderr: string
	exitCode: number
}> {
	return new Promise((resolve, reject) => {
		exec(
			`bun run bin/chop.ts ${args}`,
			{ encoding: "utf-8", timeout: 20_000, env: { ...process.env, NO_COLOR: "1" } },
			(error, stdout, stderr) => {
				const exitCode = error ? error.code : 0
				if (typeof exitCode !== "number") {
					reject(error)
					return
				}
				resolve({ stdout, stderr, exitCode })
			},
		)
	})
}

// ============================================================================
// Background RPC Server for E2E Tests
// ============================================================================

/** Handle to a background test RPC server. */
export interface TestServer {
	/** Port the server is listening on. */
	readonly port: number
	/** Kill the server process. */
	readonly kill: () => void
}

/**
 * Start a background RPC server for E2E testing.
 *
 * Spawns `src/cli/test-server.ts` in a child process. The server
 * pre-deploys a contract at `0x00...42` that returns `0x42` when called.
 * Resolves once the server prints its port.
 *
 * The caller MUST call `server.kill()` in `afterAll()` to clean up.
 */
export function startTestServer(): Promise<TestServer> {
	const timeout = Number(process.env.TEST_SERVER_TIMEOUT ?? 30_000)

	const proc = spawn("bun", ["run", "src/cli/test-server.ts"], {
		cwd: process.cwd(),
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, NO_COLOR: "1" },
	})
	return awaitPort(proc, timeout)
}

export function awaitPort(proc: ChildProcess, timeout: number): Promise<TestServer> {
	return new Promise((resolve, reject) => {
		let settled = false
		let buffer = ""
		const finish = (result: Error | number) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			if (result instanceof Error) reject(result)
			else resolve({ port: result, kill: () => proc.kill() })
		}
		const timer = setTimeout(() => {
			finish(new Error(`Test server start timeout (${timeout}ms)`))
			proc.kill()
		}, timeout)
		proc.on("error", finish)
		proc.once("exit", (code) => finish(new Error(`Test server exited with code ${code} before starting`)))
		proc.stderr?.resume()
		proc.stdout?.on("data", (data: Buffer) => {
			if (settled) return
			const lines = (buffer + data.toString()).split(/\r?\n/)
			buffer = lines.pop() ?? ""
			for (const line of lines) {
				const match = /^PORT:(\d+)$/.exec(line)
				if (match && Number(match[1]) > 0 && Number(match[1]) <= 65535) finish(Number(match[1]))
			}
		})
	})
}
