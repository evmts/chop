// Negative controls: break one thing at a time and require the right layer to notice.
// Works on copies under TMPDIR; the checked-in sources are never touched. Needs `lake`.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { root } from "./lib.mjs"

const proof = [
	["Analyze.lean", "a.go 22100 next st", "a.go 20000 next st", "underprice a storage write"],
	["Analyze.lean", "a.go 2100 next (.top :: st)", "a.go 100 next (.top :: st)", "assume every slot is warm"],
	["Analyze.lean", "cost + max r₁.gas r₂.gas", "cost + r₁.gas", "ignore the taken branch"],
	["Analyze.lean", "r₁.reverts || r₂.reverts", "r₁.reverts && r₂.reverts", "miss a reverting branch"],
	["Analyze.lean", "off + 32 ≤ 64 ∨ 96 ≤ off", "off + 32 ≤ 65 ∨ 96 ≤ off", "ignore an overlapping write"],
	["Analyze.lean", "if o.toNat = 64 then a.ptr else .top", "a.ptr", "confuse memory addresses"],
	["Analyze.lean", "if n = 224 then .const s else .top", ".const s", "treat any shift as the selector"],
	["Code.lean", "if c.byte pc = 0x5b then mask", "if c.byte pc = 0x5a then mask", "mark the wrong opcode as a destination"],
	["Tx.lean", "perEmptyAccountCost : Nat := 25000", "perEmptyAccountCost : Nat := 12500", "use the refund constant as the charge"],
]
const model = [
	["Machine.lean", "bin fun a b => if b = 0 then 0 else a % b", "bin (· % ·)", "x mod 0 = x"],
	["Machine.lean", "bin fun a b => ofBool (a.slt b)", "bin fun a b => ofBool (a.ult b)", "signed comparison as unsigned"],
	["Machine.lean", "3 * w + w * w / 512", "2 * w + w * w / 512", "cheaper memory"],
	["Code.lean", "8 * (c.size + 33 - (pc + 1 + n))", "8 * (c.size + 33 - (pc + n))", "misread PUSH data"],
]

function build([file, from, to, label]) {
	const dir = mkdtempSync(join(tmpdir(), "port-4249-"))
	// The manifest records the package path relative to the original directory.
	cpSync(`${root}lean`, dir, { recursive: true, filter: (from) => !from.endsWith("lake-manifest.json") })
	const config = join(dir, "lakefile.toml")
	writeFileSync(config, readFileSync(config, "utf8").replace("../../../verify/lean", resolve(root, "../../verify/lean")))
	const path = join(dir, "ChopCert", file)
	const text = readFileSync(path, "utf8")
	assert.equal(text.split(from).length, 2, `${label}: mutation target must occur once`)
	writeFileSync(path, text.replace(from, to))
	const run = spawnSync("lake", ["build"], { cwd: dir, encoding: "utf8" })
	if (run.error) throw run.error
	return { ok: run.status === 0, text: run.stdout + run.stderr, bin: join(dir, ".lake/build/bin/chopcert") }
}

const control = build(["Tx.lean", "def perEmptyAccountCost", "def perEmptyAccountCost", "nothing"])
assert(control.ok, control.text)
console.log("unmutated copy builds")
for (const mutation of proof) {
	const { ok, text } = build(mutation)
	assert(!ok && /error: ChopCert\/\w+\.lean/.test(text), `proofs accepted: ${mutation[3]}`)
	console.log("rejected by the proofs:", mutation[3])
}
for (const mutation of model) {
	// A wrong model can still be internally consistent, so only the real EVM exposes it.
	const { ok, text, bin } = build(mutation)
	assert(ok, text)
	const run = spawnSync(process.execPath, [`${root}test/certify.mjs`], { env: { ...process.env, CHOPCERT: bin }, encoding: "utf8" })
	assert(run.status !== 0 && /AssertionError/.test(run.stderr), `conformance accepted: ${mutation[3]}`)
	console.log("proofs still pass, rejected by the EVM comparison:", mutation[3])
}
console.log(JSON.stringify({ proofMutants: proof.length, modelMutants: model.length }))
