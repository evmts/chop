/** A local devnet without an ENS registry must reject forward and reverse lookups. */

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type TestServer, runCli, startTestServer } from "../test-helpers.js"

// ============================================================================
// CLI E2E — resolve-name command wiring against running server
// ============================================================================

describe("CLI E2E — resolve-name command wiring", () => {
	let server: TestServer

	beforeAll(async () => {
		server = await startTestServer()
	}, 35_000)

	afterAll(() => {
		server?.kill()
	})

	for (const name of ["vitalik.eth", "sub.domain.eth"]) {
		for (const format of ["", "--json"]) {
			it(`rejects missing registry for ${name} ${format}`, async () => {
				const result = await runCli(`resolve-name ${name} -r http://127.0.0.1:${server.port} ${format}`)
				expect(result.exitCode).not.toBe(0)
				expect(result.stdout.trim()).not.toBe("0x")
			})
		}
	}
})

// ============================================================================
// CLI E2E — lookup-address command wiring against running server
// ============================================================================

describe("CLI E2E — lookup-address command wiring", () => {
	let server: TestServer

	beforeAll(async () => {
		server = await startTestServer()
	}, 35_000)

	afterAll(() => {
		server?.kill()
	})

	it("lookup-address exits non-zero (no ENS registry on devnet)", async () => {
		const addr = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
		const result = await runCli(`lookup-address ${addr} -r http://127.0.0.1:${server.port}`)
		expect(result.exitCode).not.toBe(0)
		const combined = result.stderr + result.stdout
		expect(combined.length).toBeGreaterThan(0)
	})

	it("lookup-address --json exits non-zero with error output", async () => {
		const addr = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"
		const result = await runCli(`lookup-address ${addr} -r http://127.0.0.1:${server.port} --json`)
		expect(result.exitCode).not.toBe(0)
		const combined = result.stderr + result.stdout
		expect(combined.length).toBeGreaterThan(0)
	})

	it("lookup-address with zero address exits non-zero", async () => {
		const addr = "0x0000000000000000000000000000000000000000"
		const result = await runCli(`lookup-address ${addr} -r http://127.0.0.1:${server.port}`)
		expect(result.exitCode).not.toBe(0)
	})
})
