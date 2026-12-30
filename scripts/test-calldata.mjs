// Exercise the TypeScript and native CLIs as a user would, including argument parsing.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"

const native = ["./zig-out/bin/chop-native"]
const cli = ["bun", "run", "bin/chop.ts"]
const address = "0x1111111111111111111111111111111111111111"

function run([command, ...prefix], ...args) {
	const result = spawnSync(command, [...prefix, ...args], { encoding: "utf8", timeout: 30000 })
	if (result.error) throw result.error
	assert.equal(result.status, 0, result.stderr)
	assert.equal(result.stderr, "")
	return result.stdout
}

const cases = [
	["totalSupply()(uint256)"],
	["transfer(address,uint256)(bool)", address, "42"],
	["record(uint256,bool)", String(2n ** 256n - 1n), "true"],
	["setMessage(string)", 'one "quote"\nand a second line'],
	["save(bytes,string)", "0x0001ff", "café"],
]

for (const [signature, ...args] of cases) {
	const data = run(cli, "calldata", signature, ...args).trimEnd()
	assert.match(data, /^0x[0-9a-f]{8}(?:[0-9a-f]{64})*$/)
	assert.equal(run(native, "calldata", signature, ...args), `${data}\n`)
	for (const options of [[], ["--json"]]) {
		const decode = ["calldata-decode", ...options, signature, data]
		assert.equal(run(native, ...decode), run(cli, ...decode), signature)
	}
	console.log("Matched text and JSON for", signature)
}
