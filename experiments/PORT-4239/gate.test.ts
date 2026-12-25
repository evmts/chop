import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { generated, verdicts } from "./certify.js"
import { startDevnet } from "./devnet.js"
import { faults, survivors, working } from "./gate.js"
import { corpus } from "./scenarios.js"
import { plan, probeOpcodes, verify } from "./verify.js"

const outside = ["Vault.holdings", "Vault.withdraw", "Factory.make", "Factory.latest"]

describe("evidence gate", () => {
	test("positive control: bytecode that chop node supports today gives equal results on both engines", async () => {
		// The program from chop's own packaged end-to-end test: add one to slot 0, log topic 9, revert if calldata.
		const runtime = "600054600101600055600960006000a136601557005b60006000fd"
		const init = `0x602a600055601b6011600039601b6000f3${runtime}`
		const seen = []
		for (const target of ["today", "candidate"] as const) {
			const node = await startDevnet(target)
			const [from] = node.accounts
			const send = async (tx: object) =>
				(
					await node.rpc("eth_getTransactionReceipt", [
						(await node.rpc("eth_sendTransaction", [{ from, ...tx }])).result,
					])
				).result as {
					contractAddress: string
					status: string
					logs: { topics: string[]; data: string }[]
				}
			const deployed = await send({ data: init })
			const to = deployed.contractAddress
			const ok = await send({ to, data: "0x" })
			const reverted = await send({ to, data: "0x01" })
			const slot = (await node.rpc("eth_getStorageAt", [to, `0x${"00".repeat(32)}`, "latest"])).result
			seen.push({
				to,
				code: (await node.rpc("eth_getCode", [to, "latest"])).result,
				ok: ok.status,
				log: ok.logs[0]?.topics,
				reverted: reverted.status,
				slot,
			})
			await node.close()
		}
		expect(seen[0]).toEqual(seen[1] as never)
		expect(seen[0]).toMatchObject({ code: `0x${runtime}`, ok: "0x1", reverted: "0x0", slot: `0x${"0".repeat(62)}2b` })
	})

	test("running out of gas is an error on both engines, never an empty success", async () => {
		for (const target of ["today", "candidate"] as const) {
			const node = await startDevnet(target)
			const loop = "0x5b6001600051016000526001600057"
			const { result, error } = await node.rpc("eth_call", [{ data: loop, gas: "0x186a0" }, "latest"])
			expect(result).toBeUndefined()
			expect(error?.toLowerCase()).toContain("out of gas")
			await node.close()
		}
	})

	test("today's node: no compiled Solidity contract in the corpus deploys", async () => {
		const report = await verify("today", corpus)
		expect(working(report)).toEqual([])
		// The plan must reach everything, and each milestone must add something.
		const milestones = plan(report.findings, await probeOpcodes("today"))
		expect(milestones.at(-1)?.total).toBe(report.subjects.size)
		expect(milestones.every((m) => m.add.length > 0)).toBe(true)
	}, 60_000)

	test("candidate: everything works except what is refused by name", async () => {
		const report = await verify("candidate", corpus)
		const failing = [...report.subjects].filter(([, ok]) => !ok).map(([name]) => name)
		expect(failing.sort()).toEqual([...outside].sort())
		expect(await survivors(report)).toEqual([])
		expect(faults).toHaveLength(8)
	}, 60_000)

	test("a contract absent from the corpus is certified from its ABI alone", async () => {
		const certify = async (seed: number) =>
			verdicts(
				await verify("candidate", await generated(resolve(import.meta.dirname, "contracts/Unseen.sol"), 8, seed), [
					true,
				]),
			)
		expect(new Set((await certify(1)).values())).toEqual(new Set(["runs"]))
		// With seed 3 no ticket exists when two readers run. Matching reverts must not count as success.
		const weak = [...(await certify(3))].filter(([, v]) => v !== "runs")
		expect(weak).toEqual([
			["Raffle.average", "only reverts"],
			["Raffle.tickets", "only reverts"],
		])
	}, 60_000)

	test("a wrong hand-written expectation is rejected even though the engines agree", async () => {
		const wrong = {
			...corpus[0],
			steps: [...(corpus[0]?.steps ?? []), { contract: "Counter", fn: "count", expect: 41n }],
		}
		await expect(verify("candidate", [wrong as never], [true])).rejects.toThrow("hand-written expectation")
	})
})
