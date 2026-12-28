// Runs the real gate against copies of this example, so the checked-in files are never edited.
// The copies stay in the system temp directory for inspection.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const here = import.meta.dirname
const read = (...path) => readFileSync(join(...path), "utf8")
const chop = (...args) => JSON.parse(execFileSync("chop", [...args, "--json"], { encoding: "utf8" })).result

const copyExample = () => {
	const directory = mkdtempSync(join(tmpdir(), "chop-gate-"))
	cpSync(here, directory, { recursive: true })
	return directory
}
const edit = (directory, file, from, to) => {
	const before = read(directory, file)
	assert.ok(before.includes(from), `${file} no longer contains ${from}`)
	writeFileSync(join(directory, file), before.replace(from, to))
}
const gate = (directory, ...flags) => {
	const { status, stdout, stderr } = spawnSync(process.execPath, [join(directory, "gate.mjs"), ...flags], {
		encoding: "utf8",
	})
	return { status, stdout, stderr }
}
const passed = { status: 0, stdout: read(here, "expected/pass.txt"), stderr: "" }

test("chop create2 reproduces a published EIP-1014 vector", () => {
	const address = chop(
		"create2",
		"--deployer", "0x00000000000000000000000000000000deadbeef",
		"--salt", "0x00000000000000000000000000000000000000000000000000000000cafebabe",
		"--init-code", "0xdeadbeef",
	)
	assert.equal(address, "0x60f3f640a8508fC6a86d45DF051962668E1e8AC7")
})

test("the checked-in release passes and its plan lands on the locked addresses", () => {
	const { factory, contracts } = JSON.parse(read(here, "release.lock.json"))
	const { status, stdout, stderr } = gate(here, "--plan")
	assert.equal(status, 0, stderr)
	const plan = JSON.parse(stdout)
	assert.deepEqual(plan.map(({ contract }) => contract), ["FeeSchedule", "PayoutLimiter"])
	for (const { contract, creates, to, value, data } of plan) {
		const { address, salt } = contracts[contract]
		assert.deepEqual({ creates, to, value, salt: data.slice(0, 66) }, { creates: address, to: factory, value: "0x0", salt })
		assert.equal(chop("create2", "--deployer", to, "--salt", salt, "--init-code", `0x${data.slice(66)}`), address)
	}
})

test("compiling for Prague is blocked, cannot be locked in, and recovers", () => {
	const directory = copyExample()
	const lock = read(directory, "release.lock.json")
	edit(directory, "release.json", '"evmVersion": "paris"', '"evmVersion": "prague"')

	const drift = { status: 1, stdout: "", stderr: read(here, "expected/drift.txt") }
	assert.deepEqual(gate(directory), drift)
	assert.deepEqual(gate(directory, "--plan"), drift)
	assert.equal(gate(directory, "--update").status, 1)
	assert.equal(read(directory, "release.lock.json"), lock)

	edit(directory, "release.json", '"evmVersion": "prague"', '"evmVersion": "paris"')
	assert.deepEqual(gate(directory), passed)
})

test("a comment edit moves the contract and its dependent until the lock is updated", () => {
	const directory = copyExample()
	edit(directory, "contracts/FeeSchedule.sol", "One basis-point fee", "A single basis-point fee")

	const { status, stderr } = gate(directory)
	assert.equal(status, 1)
	const [feeSchedule, payoutLimiter] = stderr.split("MOVED   PayoutLimiter")
	assert.match(feeSchedule, /^MOVED {3}FeeSchedule\n.*\n.*\n {8}because {2}creation code changed\n$/)
	assert.doesNotMatch(payoutLimiter, /creation code changed|BLOCKED/)
	assert.match(payoutLimiter, /because {2}feeSchedule: 0x7e701388\w+ -> 0x\w{40}\nFAILED/)

	assert.equal(gate(directory, "--update").status, 0)
	const [was, is] = [here, directory].map((path) => JSON.parse(read(path, "release.lock.json")).contracts)
	assert.notEqual(is.FeeSchedule.address, was.FeeSchedule.address)
	assert.notEqual(is.PayoutLimiter.address, was.PayoutLimiter.address)
	assert.equal(is.PayoutLimiter.constructorArgs.feeSchedule, is.FeeSchedule.address)
})

test("a truncated constructor address is rejected before it is encoded", () => {
	const directory = copyExample()
	edit(directory, "release.json", "0xCd14Dd533686F56bF7111bdeFCD2a57f0BE4EF1e", "0xCd14Dd533686F56bF7111bdeFCD2a57f0BE4EF")
	const { status, stderr } = gate(directory)
	assert.equal(status, 1)
	assert.match(stderr, /^chop to-check-sum-address failed: Invalid address: "0xCd14Dd533686F56bF7111bdeFCD2a57f0BE4EF"/)
})

test("the README shows the exact pass and failure output", () => {
	const readme = read(here, "README.md")
	for (const file of ["expected/pass.txt", "expected/drift.txt"]) assert.ok(readme.includes(read(here, file)), file)
})
