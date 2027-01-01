// Negative control for differential.mjs: rebuild the engine with one deliberate bug at a time and
// require the comparison to notice. Usage: ANVIL=<binary> node mutants.mjs <empty work directory>
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const here = fileURLToPath(new URL(".", import.meta.url)), work = resolve(process.argv[2])
const mutants = {
	"signed modulo takes the divisor's sign": ["else sp[-1] = na ? negate(&r) : r;", "else sp[-1] = nb ? negate(&r) : r;"],
	"division correction step skipped": ["u[j + n] += (u32)k;", "u[j + n] += 0; qh++;"],
	"cold storage read costs 2000": ["USE(warmS(s) ? 100 : 2100);", "USE(warmS(s) ? 100 : 2000);"],
	"no refund for restoring a slot": ["refund += isz(&s->orig) ? 19900 : 2800;", "refund += 0;"],
	"warm set survives a reverted call": ["case J_WARM_A: A(j->ref)->warm = j->aux; break;", "case J_WARM_A: break;"],
	"transient storage survives a revert": ["case J_TVAL: S(j->ref)->tval = j->old; S(j->ref)->tepoch = j->aux; break;", "case J_TVAL: break;"],
	"all gas forwarded, not 63/64": ["i64 g = gas - gas / 64;\n\t\t\tif (fits64(t)", "i64 g = gas;\n\t\t\tif (fits64(t)"],
	"logs of a reverted call are kept": ["logPos = f->logmark; logCount = f->logcmark; refund", "refund"],
	"delegatecall reports the wrong caller": ["memcpy(c->caller, f->caller, 20); c->value = f->value;", "memcpy(c->caller, A(f->self)->addr, 20); c->value = f->value;"],
	"doomed contracts are kept": ["if (j->type != J_DOOM) continue;", "continue;"],
}
const source = readFileSync(`${here}/evm.c`, "utf8")
let missed = 0
for (const [i, [name, [from, to]]] of Object.entries(mutants).entries()) {
	if (source.split(from).length !== 2) throw new Error(`mutation target is not unique: ${name}`)
	const dir = `${work}/m${i}`
	mkdirSync(dir)
	for (const f of ["evm.mjs", "sol.mjs", "devnet.mjs", "lib.mjs", "differential.mjs", "build.sh"]) cpSync(`${here}/${f}`, `${dir}/${f}`)
	writeFileSync(`${dir}/evm.c`, source.replace(from, to))
	const built = spawnSync("sh", ["build.sh"], { cwd: dir })
	if (built.status) throw new Error(String(built.stderr))
	const run = spawnSync(process.execPath, ["differential.mjs", process.argv[3] ?? "2000", "1"], { cwd: dir, encoding: "utf8" })
	const summary = JSON.parse(run.stdout.trim().split("\n").at(-1))
	console.log(`${summary.mismatches ? "caught" : "MISSED"} (${summary.mismatches} of ${summary.compared})  ${name}`)
	missed += !summary.mismatches
}
process.exitCode = missed ? 1 : 0
