// One command from source to result, no server and no external node:
//   node try.mjs fixtures/Shop.sol Till "constructor @1000" "buy(uint256) 5 @15" "sold()"
// Each step is a call from the first development account; "@N" sends N wei. Static arguments only.
import { parseArgs } from "node:util"
import { ACCOUNTS, Devnet } from "./devnet.mjs"
import { bytes, hex, word } from "./evm.mjs"
import { encode } from "./lib.mjs"
import { compile } from "./sol.mjs"

const { positionals: [file, name, ...steps] } = parseArgs({ allowPositionals: true })
if (!name) { console.error('usage: node try.mjs File.sol Contract ["constructor args @wei"] "sig args @wei"...'); process.exit(2) }
const parse = (s) => { const [sig, ...rest] = s.split(/\s+/); return { sig, args: rest.filter((a) => !a.startsWith("@")), value: BigInt(rest.find((a) => a.startsWith("@"))?.slice(1) ?? 0) } }
const artifacts = compile(file)
const target = artifacts.find((a) => a.name === name)
if (!target) throw new Error(`no contract ${name} in ${file}`)
const net = new Devnet({ artifacts })
const show = (label, r) => {
	console.log(`${r.success ? "ok  " : "FAIL"} ${label}  gas ${r.gasUsed}${r.success && r.output.length && !r.created ? `  -> ${hex(r.output)}` : ""}${r.logs.length ? `  ${r.logs.length} log(s)` : ""}`)
	if (!r.success) { console.log(net.explain(r).replace(/^/gm, "     ")); process.exitCode = 1 }
	return r
}
const ctor = steps[0]?.startsWith("constructor") ? parse(steps.shift()) : { args: [], value: 0n }
const { created: to, success } = show(`deploy ${name}`, net.send({ from: ACCOUNTS[0], data: Buffer.concat([target.init, ...ctor.args.map((a) => word(a))]), value: ctor.value }))
if (success) for (const s of steps) { const { sig, args, value } = parse(s); show(s, net.send({ from: ACCOUNTS[0], to, data: bytes(encode(sig, args)), value })) }
