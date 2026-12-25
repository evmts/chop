// Time to a certified bound, process start included.
import solc from "solc"
import { compile, lean } from "./lib.mjs"

const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1]
const time = (f, n = 21) => median(Array.from({ length: n }, () => { const t = performance.now(); f(); return performance.now() - t }))
const ledger = compile("Ledger")
const body = Array.from({ length: 107 }, (_, i) => `mapping(address=>uint256) m${i}; function f${i}(address a, uint256 v) external { require(m${i}[a] >= v); m${i}[a] -= v; m${i}[msg.sender] += v; }`).join("\n")
const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "Big.sol": { content: `// SPDX-License-Identifier: MIT\npragma solidity ^0.8.20; contract Big { ${body} }` } }, settings: { evmVersion: "prague", optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["evm.deployedBytecode.object"] } } } })))
const big = out.contracts["Big.sol"].Big.evm.deployedBytecode.object
const report = {}
for (const [name, code] of [["Ledger", ledger.code], ["Big", big]]) {
	report[name] = { bytes: code.length / 2, result: lean("bound", [`${code} -`])[0], medianMs: +time(() => lean("bound", [`${code} -`])).toFixed(1) }
}
console.log(JSON.stringify(report, null, 1))
