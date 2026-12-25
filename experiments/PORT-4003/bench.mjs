// Latency and throughput on identical bytecode, calldata and starting state. Every result is checked, so a
// backend that does not really execute cannot win. Prints one JSON line.
// Usage: CHOP_DIR=<built chop> ANVIL=<binary> [EVM_JS=<dir with node_modules/@ethereumjs/evm>] node bench.mjs
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { ACCOUNTS, Devnet } from "./devnet.mjs"
import { bytes, hex, word } from "./evm.mjs"
import { encode, freePort, start } from "./lib.mjs"
import { compile } from "./sol.mjs"

const here = (p) => fileURLToPath(new URL(p, import.meta.url))
const { CHOP_DIR, ANVIL, EVM_JS } = process.env
const art = Object.fromEntries(compile(here("./fixtures/Shop.sol")).map((a) => [a.name, a.init]))
const [A, B] = ACCOUNTS, LEDGER = "0x5fbdb2315678afecb367f032d93f642f64180aa3", LAB = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"
const supply = 10n ** 30n
// constructor(string name, uint256 supply) with name "Beans"
const ledgerInit = Buffer.concat([art.Ledger, word(64), word(supply), word(5), Buffer.from("Beans".padEnd(32, "\0"))])
const move = encode("transfer(address,uint256)", [B, 1]), spin = encode("spin(uint256)", [20_000]), balance = encode("balanceOf(address)", [B])
const median = (a) => a.toSorted((x, y) => x - y)[a.length >> 1]
const time = async (runs, f) => { const t = []; for (let i = 0; i < runs; i++) { const s = performance.now(); await f(i); t.push(performance.now() - s) } return Number(median(t).toFixed(3)) }
const rate = async (n, f) => { const s = performance.now(); for (let i = 0; i < n; i++) await f(i); return Math.round((n * 1000) / (performance.now() - s)) }
const same = (got, want, what) => { if (got !== want) throw new Error(`${what}: got ${got}, want ${want}`) }
const rss = (pid) => Math.round(Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024)
const out = {}
let spinResult

{ // Candidate, in process
	const net = new Devnet()
	for (const data of [ledgerInit, art.Lab]) net.send({ from: A, data })
	const m = bytes(move), sp = bytes(spin), r = {}
	spinResult = hex(net.call({ to: LAB, data: sp }).output)
	r.spin20kMs = await time(9, () => same(hex(net.call({ to: LAB, data: sp }).output), spinResult, "spin"))
	const n = 50_000
	r.transferPerSec = await rate(n, () => { if (!net.send({ from: A, to: LEDGER, data: m }).success) throw new Error("transfer failed") })
	same(BigInt(hex(net.call({ to: LEDGER, data: bytes(balance) }).output)), BigInt(n), "balance")
	// Snapshot, one transfer, revert, while the chain holds many occupied slots.
	for (const slots of [0, 100_000]) {
		for (let i = 0; i < slots; i++) net.evm.setStorage(LEDGER, (1n << 200n) + BigInt(i), 1n)
		r[`snapshotLoopMs_${slots}`] = await time(200, () => { const id = net.snapshot(); net.send({ from: A, to: LEDGER, data: m }); net.revert(id) })
	}
	out.candidateInProcess = r
}
if (EVM_JS) { // Improvement on the current stack: an existing pure JavaScript interpreter, in process
	const req = createRequire(`${EVM_JS}/package.json`)
	const { createEVM } = req("@ethereumjs/evm"), { Common, Mainnet } = req("@ethereumjs/common"), { createAddressFromString, Account } = req("@ethereumjs/util")
	const evm = await createEVM({ common: new Common({ chain: Mainnet, hardfork: "prague" }) })
	const caller = createAddressFromString(A)
	await evm.stateManager.putAccount(caller, new Account(0n, 10n ** 24n))
	const make = async (data) => (await evm.runCall({ caller, origin: caller, data, gasLimit: 30_000_000n })).createdAddress
	const ledger = await make(ledgerInit), lab = await make(art.Lab)
	const run = async (to, data) => { const r = await evm.runCall({ caller, origin: caller, to, data, gasLimit: 30_000_000n }); if (r.execResult.exceptionError) throw r.execResult.exceptionError; return hex(r.execResult.returnValue) }
	const m = bytes(move), sp = bytes(spin), n = 5000, r = {}
	await run(lab, sp)
	r.spin20kMs = await time(5, async () => same(await run(lab, sp), spinResult, "spin"))
	r.transferPerSec = await rate(n, () => run(ledger, m)) // message calls only: no fee, nonce, receipt or block work
	same(BigInt(await run(ledger, bytes(balance))), BigInt(n), "balance")
	out.ethereumjsInProcess = r
}
const overRpc = async (node, n) => {
	const { rpc } = node, r = { readyMs: Math.round(node.readyMs) }
	const send = async (tx) => {
		const h = await rpc("eth_sendTransaction", { from: A, gas: "0x989680", ...tx })
		let x
		while (!(x = await rpc("eth_getTransactionReceipt", h))) await new Promise((ok) => setImmediate(ok))
		if (x.status !== "0x1") throw new Error("transaction failed")
	}
	for (const data of [ledgerInit, art.Lab]) await send({ data: hex(data) })
	const call = (to, data) => rpc("eth_call", { to, data, gas: "0x1c9c380" }, "latest")
	await call(LAB, spin)
	r.spin20kMs = await time(9, async () => same(await call(LAB, spin), spinResult, "spin"))
	r.callMs = await time(300, () => call(LEDGER, balance))
	r.transferPerSec = await rate(n, () => send({ to: LEDGER, data: move }))
	same(BigInt(await call(LEDGER, balance)), BigInt(n), "balance")
	r.snapshotLoopMs_0 = await time(100, async () => { const id = await rpc("evm_snapshot"); await send({ to: LEDGER, data: move }); await rpc("evm_revert", id) })
	r.rssMiB = rss(node.pid)
	return r
}
for (const [name, cmd, args] of [["candidateRpc", process.execPath, [here("./rpc.mjs")]], ["anvilRpc", ANVIL, ["--silent", "--hardfork", "prague"]]]) {
	const port = await freePort(), node = await start(cmd, [...args, "--port", String(port)], port)
	try { out[name] = await overRpc(node, 2000) } finally { await node.stop() }
}
{ // chop as shipped can only be timed on code inside its opcode subset: return one stored word
	const port = await freePort(), tiny = "0x602a60005260206000f3", want = `0x${"2a".padStart(64, "0")}`
	const node = await start(process.execPath, [`${CHOP_DIR}/dist/bin/chop.js`, "node", "--port", String(port)], port)
	const at = `0x${"c0".repeat(20)}`
	try {
		await node.rpc("anvil_setCode", at, tiny)
		same(await node.rpc("eth_call", { to: at, data: "0x" }, "latest"), want, "tiny")
		out.original = { readyMs: Math.round(node.readyMs), tinyCallMs: await time(300, () => node.rpc("eth_call", { to: at, data: "0x" }, "latest")), rssMiB: rss(node.pid) }
		// Negative control: the real contract does not deploy here, so the benchmark above cannot run.
		const h = await node.rpc("eth_sendTransaction", { from: A, data: hex(ledgerInit), gas: "0x989680" })
		out.original.ledgerDeployStatus = (await node.rpc("eth_getTransactionReceipt", h)).status
	} finally { await node.stop() }
	const p2 = await freePort(), c = await start(process.execPath, [here("./rpc.mjs"), "--port", String(p2)], p2)
	try {
		await c.rpc("anvil_setCode", at, tiny)
		same(await c.rpc("eth_call", { to: at, data: "0x" }, "latest"), want, "tiny")
		out.candidateRpc.tinyCallMs = await time(300, () => c.rpc("eth_call", { to: at, data: "0x" }, "latest"))
	} finally { await c.stop() }
}
console.log(JSON.stringify(out, null, 1))
