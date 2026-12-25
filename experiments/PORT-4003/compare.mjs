// The user's task on identical input: deploy and use compiled Solidity through JSON-RPC on
// (1) chop as shipped, (2) this prototype, (3) Anvil as the reference.
// Usage: CHOP_DIR=<built chop> ANVIL=<anvil binary> node compare.mjs
import { fileURLToPath } from "node:url"
import { compile } from "./sol.mjs"
import { encode, freePort, start } from "./lib.mjs"

const here = (p) => fileURLToPath(new URL(p, import.meta.url))
const { CHOP_DIR, ANVIL } = process.env
const A = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", B = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
const art = Object.fromEntries(compile(here("./fixtures/Shop.sol")).map((a) => [a.name, `0x${a.init.toString("hex")}`]))
const ports = [await freePort(), await freePort(), await freePort()]
const nodes = {
	original: await start(process.execPath, [`${CHOP_DIR}/dist/bin/chop.js`, "node", "--port", String(ports[0])], ports[0]),
	candidate: await start(process.execPath, [here("./rpc.mjs"), "--port", String(ports[1])], ports[1]),
	anvil: await start(ANVIL, ["--silent", "--hardfork", "prague", "--port", String(ports[2])], ports[2]),
}
// Contract addresses follow from the sender's nonce, so they are the same on every node.
const till = "0x5fbdb2315678afecb367f032d93f642f64180aa3", ledger = "0xa16e02e87b7454126e5e10d957a927a7f5b5d2be"
const lab = "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"
const tx = (from, to, data, value = 0, gas = 10_000_000) => ({ kind: "tx", from, ...(to ? { to } : {}), data, value, gas })
const call = (to, data) => ({ kind: "call", to, data })
const store = (address, slot) => ({ kind: "storage", address, slot })
const digest = "0x456e9aea5e197a1f1af7a3e85a3212fa4049a3ba34c2289b4c860fc0b0c64ef3"
// Representative use first, then adverse input.
const steps = [
	["negative control: plain transfer", tx(B, A, "0x", 7)],
	["negative control: tiny hand-written init code", tx(B, null, "0x60016000556001600a60003960016000f300")],
	["deploy Till (constructor deploys Ledger)", tx(A, null, art.Till, 1000)],
	["deploy Lab", tx(A, null, art.Lab)],
	["buy 5", tx(B, till, encode("buy(uint256)", [5]), 15)],
	["read balanceOf", call(ledger, encode("balanceOf(address)", [B]))],
	["read string name", call(ledger, encode("name()"))],
	["read immutable owner", call(ledger, encode("owner()"))],
	["approve", tx(B, ledger, encode("approve(address,uint256)", [till, 4]))],
	["refund 4 (nested call and value out)", tx(B, till, encode("refund(uint256)", [4]))],
	["storage slot sold", store(till, `0x${"2".padStart(64, "0")}`)],
	["try/catch around a failing call", tx(B, till, encode("tryBuyMore(uint256)", [10n ** 30n]))],
	["sort 60 values, sha256, dynamic storage", tx(A, lab, encode("sort(uint256)", [60]))],
	["read digest", call(lab, encode("digest()"))],
	["clear storage (refund cap)", tx(A, lab, encode("clear()"))],
	["dry-run deployment (eth_call without to)", { kind: "call", data: art.Lab }],
	["signed division edge", call(lab, encode("signed(int256,int256)", [-(2n ** 255n), -1n]))],
	["ecrecover", call(lab, encode("recover(bytes32,uint8,bytes32,bytes32)", [digest, 28, "0x9242685bf161793cc25603c231bc2f568eb630ea16aa137d2664ac8038825608", "0x4f8ae3bd7535248d0bd448298cc2e2071e56992d0774dc340c368ae950852ada"]))],
	["adverse: wrong payment", tx(B, till, encode("buy(uint256)", [5]), 14)],
	["adverse: custom error from nested call", tx(B, till, encode("buy(uint256)", [2_000_000]), 6_000_000)],
	["adverse: checked underflow", tx(B, till, encode("refund(uint256)", [9]))],
	["adverse: index out of range", call(till, encode("buyers(uint256)", [99]))],
	["adverse: unknown selector", tx(B, till, "0xdeadbeef")],
	["adverse: infinite loop", tx(B, lab, encode("forever()"), 0, 3_000_000)],
	["adverse: 63/64 self-call recursion", tx(B, lab, encode("dive(uint256)", [300]), 0, 20_000_000)],
	["adverse: memory hog", tx(B, lab, encode("hog(uint256)", [10n ** 9n]))],
	["adverse: gas limit below need", tx(B, till, encode("buy(uint256)", [1]), 3, 60_000)],
	["adverse: init code over the size limit", tx(A, null, `0x${"00".repeat(49153)}`)],
	["state after all failures: sold", call(till, encode("sold()"))],
	["state after all failures: balance", call(ledger, encode("balanceOf(address)", [B]))],
]
const strip = (l) => ({ address: l.address.toLowerCase(), topics: l.topics, data: l.data })
const observe = async (rpc, s) => {
	try {
		if (s.kind === "call") return { output: await rpc("eth_call", { to: s.to, data: s.data }, "latest") } // `to` undefined means a dry-run creation
		if (s.kind === "storage") return { word: await rpc("eth_getStorageAt", s.address, s.slot, "latest") }
		const hash = await rpc("eth_sendTransaction", { from: s.from, to: s.to, data: s.data, value: `0x${s.value.toString(16)}`, gas: `0x${s.gas.toString(16)}` })
		let r
		while (!(r = await rpc("eth_getTransactionReceipt", hash))) await new Promise((ok) => setTimeout(ok, 5)) // Anvil mines asynchronously
		return { status: r.status, gasUsed: Number(r.gasUsed), created: r.contractAddress?.toLowerCase() ?? null, logs: r.logs.map(strip) }
	} catch (e) {
		// Wording differs between nodes; compare that it failed and which data it carried.
		return { rejected: true, data: typeof e.data === "string" ? e.data : "0x", message: e.message }
	}
}
const key = ({ message, ...r }) => JSON.stringify(r)
// Guard against vacuous agreement: the reference itself must do what each step claims.
const refused = (r) => r.rejected === true || r.status === "0x0"
const score = { original: 0, candidate: 0 }
try {
for (const [name, s] of steps) {
	const [o, c, a] = await Promise.all([nodes.original, nodes.candidate, nodes.anvil].map((n) => observe(n.rpc, s)))
	const row = { step: name, original: key(o) === key(a), candidate: key(c) === key(a) }
	score.original += row.original; score.candidate += row.candidate
	if (refused(a) !== (name.startsWith("adverse") && !name.includes("recursion")) || a.output === "0x") throw new Error(`reference did not exercise "${name}": ${JSON.stringify(a)}`)
	const short = (r) => (r.rejected ? `error ${r.message.split("\n")[0].slice(0, 60)}` : (r.output ?? r.word)?.slice(0, 74) ?? `status ${r.status} gas ${r.gasUsed} logs ${r.logs.length}`)
	console.log(`${row.original ? "same" : "DIFF"} ${row.candidate ? "same" : "DIFF"}  ${name}\n       original:  ${short(o)}\n       candidate: ${short(c)}\n       anvil:     ${short(a)}`)
}
console.log(JSON.stringify({ steps: steps.length, matchingAnvil: score, readyMs: Object.fromEntries(Object.entries(nodes).map(([k, n]) => [k, Math.round(n.readyMs)])) }))
process.exitCode = score.candidate === steps.length ? 0 : 1
} finally {
	await Promise.all(Object.values(nodes).map((n) => n.stop()))
}
