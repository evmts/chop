# Run compiled Solidity inside chop (experiment)

`chop node`, the MCP server and the TUI execute a limited opcode subset, so contracts compiled by `chop compile`
do not deploy there. This directory is a side-by-side prototype that does run them: a freestanding EVM in C
compiled to a small WebAssembly file, with a development chain and a JSON-RPC server on top. Nothing in `src/` changes.

**Do not adopt this engine as it stands.** `@tevm/guillotine-mini`, from chop's own maintainers, also runs these contracts and
fits the unused `EvmWasmLive` slot. Wire that in first. What this experiment adds is the source-line failure report, the
comparison harness, and a speed reference.

keccak256 and precompiles come from `@tevm/voltaire`, the Solidity compiler from `solc`. Both are already chop dependencies.

## Try it

Needs clang with the wasm32 target, `wasm-ld`, and Node.js 22 with chop's dependencies installed.

```bash
sh experiments/PORT-4003/build.sh
cd experiments/PORT-4003
node try.mjs fixtures/Shop.sol Till "constructor @1000" "buy(uint256) 5 @15" "buy(uint256) 5 @14"
```

The last call fails and names the statement: `at Till (Shop.sol:63:9)  require(msg.value == units * price, ...)`.

The server works with the existing chop CLI. `--sol` adds source locations to revert messages.

```bash
node rpc.mjs --port 8545 --sol fixtures/Shop.sol
chop compile fixtures/Shop.sol --contract Till --deploy http://127.0.0.1:8545 --from 0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
```

## Check it

`CHOP_DIR` is a chop checkout after `bun run build` (default: this one). `ANVIL` is an Anvil 1.7 binary.

| Command | What it checks |
|---|---|
| `node --test test.mjs` | Known results, failure explanations, snapshots, limits. No Anvil needed |
| `node compare.mjs` | The same 30 steps on shipped chop, this prototype and Anvil |
| `node differential.mjs 10000 1` | Random programs against Anvil: gas, logs, output, storage. `--mutate` must fail |
| `node mutants.mjs <empty dir>` | Ten deliberate engine bugs must each be caught by the previous check |
| `GUILLOTINE=<dir> node upstream.mjs` | Outputs, gas and speed against `@tevm/guillotine-mini` installed in `<dir>` |
| `EVM_JS=<dir> node bench.mjs` | Latency and throughput. `EVM_JS` holds an installed `@ethereumjs/evm` |

## Not supported

Requests for these fail with an error rather than an approximate answer: fork mode, historical state, raw signed
transactions, impersonation, access lists, blob and EIP-7702 transactions, `debug_*` methods, library linking.
A location marked `[approximate]` could not be confirmed, because the optimizer shares revert code between statements.
Engine limits are 256 MiB of EVM memory, 64 MiB of init code, 32 MiB of logs and 16 MiB of return data per transaction.
