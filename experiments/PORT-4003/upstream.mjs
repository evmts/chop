// The strongest improvement on chop's own stack: @tevm/guillotine-mini, the engine its unused EvmWasmLive slot
// was written for. Runs the same message calls as this prototype, checks outputs and execution gas, and times both.
// Usage: GUILLOTINE=<dir with node_modules/@tevm/guillotine-mini> CHOP_DIR=<chop> node upstream.mjs
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { ACCOUNTS, Devnet } from "./devnet.mjs"
import { bytes, hex, word } from "./evm.mjs"
import { encode } from "./lib.mjs"
import { compile } from "./sol.mjs"

const pkg = `${process.env.GUILLOTINE}/node_modules/@tevm/guillotine-mini`
const { createEvm } = await import(pathToFileURL(`${pkg}/dist/index.js`))
const version = createRequire(import.meta.url)(`${pkg}/package.json`).version
const fresh = async () => createEvm({
	wasm: readFileSync(`${pkg}/zig-out/bin/guillotine_mini.wasm`), hardfork: "prague",
	blockContext: { chainId: 31337n, blockNumber: 1n, gasLimit: 30_000_000n, baseFee: 0n },
})
const [A, B] = ACCOUNTS, LEDGER = "0x5fbdb2315678afecb367f032d93f642f64180aa3", LAB = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"
const art = Object.fromEntries(compile(fileURLToPath(new URL("./fixtures/Shop.sol", import.meta.url))).map((a) => [a.name, a.init]))
const ledgerInit = Buffer.concat([art.Ledger, word(64), word(10n ** 30n), word(5), Buffer.from("Beans".padEnd(32, "\0"))])
// Upstream reports execution gas only. Transactions add the intrinsic cost and, on Prague, the EIP-7623 floor.
const floor = (d) => d.reduce((g, b) => g + (b ? 40n : 10n), 21_000n)
const intrinsic = (d) => d.reduce((g, b) => g + (b ? 16n : 4n), 21_000n)

const ours = new Devnet({ gasLimit: 30_000_000n })
for (const data of [ledgerInit, art.Lab]) ours.send({ from: A, data })
const theirs = await fresh()
theirs.setBalance(A, 10n ** 22n)
// Run init code at the target address, then install what it returned: what chop's sendTransaction handler does.
const rows = []
for (const [to, init] of [[LEDGER, ledgerInit], [LAB, art.Lab]]) {
	const r = theirs.callSync({ bytecode: init, to, caller: A, origin: A, gas: 20_000_000n })
	rows.push(["deploy", r.success && r.outputHex === hex(ours.evm.account(to).code)])
	for (const c of r.storageChanges) theirs.setStorage(c.address, c.slot, c.newValue ?? c.value)
	theirs.setCode(to, r.output)
}
const code = { [LEDGER]: hex(ours.evm.account(LEDGER).code), [LAB]: hex(ours.evm.account(LAB).code) }
const call = (to, data, gas = 20_000_000n) => theirs.callSync({ to, bytecode: code[to], caller: B, origin: B, data, gas })
const steps = [
	["balanceOf", LEDGER, encode("balanceOf(address)", [A])], ["name", LEDGER, encode("name()")], ["owner", LEDGER, encode("owner()")],
	["short transfer reverts", LEDGER, encode("transfer(address,uint256)", [A, 5])], ["signed division", LAB, encode("signed(int256,int256)", [-(2n ** 255n), -1n])],
	["spin", LAB, encode("spin(uint256)", [200])], ["sort and sha256", LAB, encode("sort(uint256)", [40])], ["recursion", LAB, encode("dive(uint256)", [50])],
	["unknown selector", LAB, "0xdeadbeef"],
]
for (const [name, to, h] of steps) {
	const data = bytes(h), extra = intrinsic(data)
	const a = ours.call({ from: B, to, data, gas: 20_000_000n + extra }), b = call(to, data)
	const spent = extra + b.gasUsed, total = spent > floor(data) ? spent : floor(data)
	rows.push([name, a.success === b.success && hex(a.output) === b.outputHex, a.gasUsed === total || `${a.gasUsed} vs ${total}`])
}
for (const [name, output, gas] of rows) console.log(`${output ? "same output" : "DIFF output"}${gas === undefined ? "" : gas === true ? ", same gas" : `, gas ${gas}`}  ${name}`)

const median = (a) => a.toSorted((x, y) => x - y)[a.length >> 1]
const time = (n, f) => { f(); const t = []; for (let i = 0; i < n; i++) { const s = performance.now(); f(); t.push(performance.now() - s) } return Number(median(t).toFixed(4)) }
const spin = bytes(encode("spin(uint256)", [20_000])), sort = bytes(encode("sort(uint256)", [60])), read = bytes(encode("balanceOf(address)", [A]))
const ok = (r) => { if (!r.success) throw new Error("call failed") }
const pair = (n, to, data) => ({ prototype: time(n, () => ok(ours.call({ from: B, to, data, gas: 29_000_000n }))), upstream: time(n, () => ok(call(to, data, 29_000_000n))) })
console.log(JSON.stringify({ version, medianMs: { spin20k: pair(15, LAB, spin), sort60: pair(51, LAB, sort), balanceOf: pair(2001, LEDGER, read) } }))
