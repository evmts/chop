// Replay contract bounds in the Lean kernel, so the compiled analyzer need not be trusted,
// and list the axioms behind the general theorems. Needs `lake` on PATH.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { compile, lean, root } from "./lib.mjs"

const { code, methods } = compile("Ledger")
const names = Object.keys(methods)
const bounds = lean("bound", names.map((n) => `${code} ${methods[n]}`)).map((l) => l.split(" "))
const t = names.indexOf("transfer(address,uint256)")
const literal = `⟨${code.length / 2}, 0x${code}⟩`
const statement = (n, gas) => `certifies ledger (some 0x${methods[n]}) 2000 20000 ⟨${gas}, ${bounds[names.indexOf(n)][2] === "may-revert"}⟩`
const check = (source) => {
	const start = performance.now()
	const run = spawnSync("lake", ["env", "lean", "--stdin"], { cwd: `${root}lean`, input: source, encoding: "utf8" })
	if (run.error) throw run.error
	return { ok: run.status === 0, text: run.stdout + run.stderr, ms: Math.round(performance.now() - start) }
}
const head = `import ChopCert.Sound\nimport ChopCert.Tx\nopen ChopCert\ndef ledger : Code := ${literal}\n`
const good = check(head + names.map((n, i) => `theorem bound_${i} : ${statement(n, bounds[i][1])} = true := by decide +kernel\n`).join("")
	+ `/-- Every transfer call given enough gas ends in STOP, RETURN or REVERT within the bound. -/
theorem transfer_safe (env : Env) (hs : Selects env (some 0x${methods[names[t]]}))
    (storage : Word → Word) (gas : Nat) (hg : ${bounds[t][1]} + 2300 ≤ gas) :
    ∃ h s', run ledger (jumpMask ledger) env 2000 (initial gas storage) = some (h, s') ∧
      h ≠ .fault ∧ gas ≤ s'.gas + ${bounds[t][1]} := by
  obtain ⟨h, s', e, f, _, g⟩ := certify_sound (certifies_sound bound_${t}) env hs storage gas hg
  exact ⟨h, s', e, f, g⟩
#print axioms transfer_safe
#print axioms certify_sound
#print axioms jumpMask_spec
#print axioms Tx.maintained_standard_shortfall
#print axioms Tx.maintained_agrees_without_auths\n`)
assert(good.ok, good.text)
const allowed = new Set(["propext", "Classical.choice", "Quot.sound"])
const lists = [...good.text.matchAll(/depends on axioms: \[([^\]]*)\]/g)].map((m) => m[1].split(/,\s*/))
assert.equal(lists.length + [...good.text.matchAll(/does not depend on any axioms/g)].length, 5, good.text)
for (const list of lists) for (const axiom of list) assert(allowed.has(axiom), `unexpected axiom ${axiom}`)

const bad = check(`${head}theorem wrong : ${statement(names[t], bounds[t][1] - 1)} = true := by decide +kernel\n`)
assert(!bad.ok && /\(kernel\) application type mismatch/.test(bad.text), "a bound that is too low must not check")
console.log(JSON.stringify({ kernelCheckedFunctions: names.length, ms: good.ms, wrongBoundRejected: !bad.ok }))
