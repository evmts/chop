// Transaction gas against the published execution-spec-tests state fixtures.
// FIXTURES=<directory holding state_tests/> node test/txgas.mjs
// Optional: MAINTAINED=<verify/lean oracle binary> adds the maintained Lean model.
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { calculateIntrinsicGas } from "../../../src/evm/intrinsic-gas.ts"
import { lean } from "./lib.mjs"

const dir = process.env.FIXTURES
assert(dir, "set FIXTURES to an unpacked execution-spec-tests v5.0.0 fixture directory")
const all = { isEip2028Enabled: true, isEip2930Enabled: true, isEip3860Enabled: true }
const specs = {
	Prague: { hardfork: "prague", ...all, isEip7623Enabled: true, isEip7702Enabled: true },
	Cancun: { hardfork: "cancun", ...all, isEip7623Enabled: false, isEip7702Enabled: false },
	Shanghai: { hardfork: "shanghai", ...all, isEip7623Enabled: false, isEip7702Enabled: false },
}
const cases = []
for (const path of readdirSync(join(dir, "state_tests"), { recursive: true })) {
	if (!path.endsWith(".json")) continue
	for (const [name, test] of Object.entries(JSON.parse(readFileSync(join(dir, "state_tests", path), "utf8")))) {
		const tx = test.transaction
		for (const [fork, posts] of Object.entries(test.post)) {
			if (!specs[fork]) continue
			for (const post of posts) {
				const why = post.expectException ?? ""
				const tooLow = /INTRINSIC_GAS_TOO_LOW|INTRINSIC_GAS_BELOW_FLOOR/.test(why)
				if (why && !tooLow) continue // rejected for another reason: says nothing about gas
				const access = tx.accessLists?.[post.indexes.data] ?? []
				cases.push({
					name, fork, tooLow,
					limit: BigInt(tx.gasLimit[post.indexes.gas]),
					data: Buffer.from(tx.data[post.indexes.data].slice(2), "hex"),
					isCreate: tx.to === "",
					accessList: access,
					keys: access.reduce((n, a) => n + a.storageKeys.length, 0),
					auths: tx.authorizationList?.length ?? 0,
				})
			}
		}
	}
}
assert(cases.length > 1000)
const row = (c) => [c.fork.toLowerCase(), c.data.toString("hex") || "-", Number(c.isCreate), c.accessList.length, c.keys, c.auths].join(" ")
const candidate = lean("txgas", cases.map(row)).map((l) => BigInt(l.split(" ")[1]))
const production = cases.map((c) => calculateIntrinsicGas({ data: c.data, isCreate: c.isCreate, accessList: c.accessList, authorizationCount: c.auths }, specs[c.fork]))
const models = { candidate, production }
if (process.env.MAINTAINED) {
	const rows = cases.map((c) => {
		const zero = c.data.reduce((n, b) => n + Number(b === 0), 0)
		return [zero, c.data.length - zero, Number(c.isCreate), c.accessList.length, c.keys, c.auths].join(" ")
	})
	models.maintainedLean = lean(undefined, rows, process.env.MAINTAINED).map((l, i) => (cases[i].fork === "Prague" ? BigInt(l) : undefined))
}
const report = {}
for (const [model, values] of Object.entries(models)) {
	const wrong = cases.flatMap((c, i) => values[i] !== undefined && c.limit < values[i] !== c.tooLow ? [{ c, value: values[i] }] : [])
	const gaps = values.map((v, i) => (v === undefined ? 0 : Number(candidate[i] - v)))
	report[model] = {
		checked: values.filter((v) => v !== undefined).length,
		wrong: wrong.length,
		largestUndercharge: gaps.reduce((a, b) => Math.max(a, b), 0),
		wrongWithAuthorizations: wrong.filter((w) => w.c.auths > 0).length,
		example: wrong.at(-1) && { test: wrong.at(-1).c.name, auths: wrong.at(-1).c.auths, gasLimit: Number(wrong.at(-1).c.limit), fixtureSaysTooLow: wrong.at(-1).c.tooLow, model: Number(wrong.at(-1).value) },
	}
}
// How sharply the fixtures pin the answer: limits of exactly the minimum, and one below it.
report.sharpness = {
	tooLow: cases.filter((c) => c.tooLow).length,
	exact: cases.filter((c, i) => c.limit === candidate[i]).length,
	oneBelow: cases.filter((c, i) => c.limit === candidate[i] - 1n).length,
	withAuthorizations: cases.filter((c) => c.auths > 0).length,
}
console.log(JSON.stringify(report, null, 1))
assert.equal(report.candidate.wrong, 0)
