# chop

Ethereum development CLI, terminal UI, and MCP server. Chop provides ABI and bytecode tools, a Solidity compiler, and an experimental in-process development node.

[![CI](https://github.com/evmts/chop/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/evmts/chop/actions/workflows/ci.yml)
[![Security](https://github.com/evmts/chop/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/evmts/chop/actions/workflows/security.yml)

## Install

Use Node.js 22 or later for the CLI and MCP server. The terminal UI requires Bun. Install a package archive from [GitHub Releases](https://github.com/evmts/chop/releases), or build one from a checkout.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run build
npm pack --ignore-scripts
npm install -g ./tevm-chop-0.1.0.tgz
```

## Quick Start

```bash
# Hash data
chop keccak "transfer(address,uint256)"

# Get a function selector
chop sig "transfer(address,uint256)"
# 0xa9059cbb

# Encode calldata
chop calldata "transfer(address,uint256)" 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 1000

# Decode calldata
chop calldata-decode "transfer(address,uint256)" 0xa9059cbb...

# Convert units
chop from-wei 1000000000000000000
# 1.000000000000000000

chop to-hex 255
# 0xff

# Start a local devnet
chop node
# Listening on http://127.0.0.1:8545
# Chain ID: 31337
# 10 funded accounts...

# Query the devnet (or any RPC)
chop balance 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 -r http://localhost:8545
chop block-number -r http://localhost:8545
```

## CLI Reference

### ABI Encoding

| Command | Description |
|---------|-------------|
| `chop abi-encode <sig> [args...]` | ABI-encode values for a function signature |
| `chop abi-encode --packed <sig> [args...]` | ABI-encode with packed encoding |
| `chop calldata <sig> [args...]` | Encode function calldata (selector + args) |
| `chop abi-decode <sig> <data>` | Decode ABI-encoded data |
| `chop calldata-decode <sig> <data>` | Decode function calldata |

### Cryptographic

| Command | Description |
|---------|-------------|
| `chop keccak <data>` | Keccak256 hash |
| `chop sig <signature>` | 4-byte function selector |
| `chop sig-event <signature>` | Event topic hash |
| `chop hash-message <message>` | EIP-191 signed message hash |

### Data Conversion

| Command | Description |
|---------|-------------|
| `chop from-wei <amount> [unit]` | Wei to ether (or gwei, etc.) |
| `chop to-wei <amount> [unit]` | Ether to wei |
| `chop to-hex <decimal>` | Decimal to hex |
| `chop to-dec <hex>` | Hex to decimal |
| `chop to-base <value> --base-out <n>` | Convert between arbitrary bases |
| `chop from-utf8 <string>` | UTF-8 to hex |
| `chop to-utf8 <hex>` | Hex to UTF-8 |
| `chop to-bytes32 <value>` | Pad value to bytes32 |
| `chop from-rlp <hex>` | RLP-decode |
| `chop to-rlp <values...>` | RLP-encode |
| `chop shl <value> <bits>` | Shift left |
| `chop shr <value> <bits>` | Shift right |

### Address Utilities

| Command | Description |
|---------|-------------|
| `chop to-check-sum-address <addr>` | EIP-55 checksum address |
| `chop compute-address --deployer <addr> --nonce <n>` | Predict CREATE address |
| `chop create2 --deployer <addr> --salt <hex> --init-code <hex>` | Predict CREATE2 address |

### Bytecode Analysis

| Command | Description |
|---------|-------------|
| `chop disassemble <bytecode>` | Disassemble EVM bytecode |
| `chop 4byte <selector>` | Look up function selector |
| `chop 4byte-event <topic>` | Look up event topic |

Signature lookups return an empty list for an unknown selector or topic.
If OpenChain returns a malformed match or a blank name, the command exits
with an error and prints no partial list.

### Chain Queries

These commands require `-r <rpc-url>` (or a running `chop node`).

| Command | Description |
|---------|-------------|
| `chop block-number` | Latest block number |
| `chop chain-id` | Chain ID |
| `chop balance <address>` | Account balance (wei) |
| `chop nonce <address>` | Account nonce |
| `chop code <address>` | Contract bytecode |
| `chop storage <address> <slot>` | Storage slot value |
| `chop block <number\|tag>` | Block details |
| `chop tx <hash>` | Transaction details |
| `chop receipt <hash>` | Transaction receipt |
| `chop logs [--address <addr>] [--topic <t>]` | Event logs |
| `chop gas-price` | Current gas price |
| `chop base-fee` | Current base fee |
| `chop call --to <addr> <sig> [args]` | Execute eth_call |
| `chop estimate --to <addr> <sig> [args]` | Estimate gas |
| `chop send --to <addr> --from <addr> <sig> [args]` | Send transaction |
| `chop rpc <method> [params...]` | Raw JSON-RPC call |
| `chop find-block <timestamp>` | Find block by timestamp |

### ENS

| Command | Description |
|---------|-------------|
| `chop namehash <name>` | Compute ENS namehash |
| `chop resolve-name <name>` | Resolve ENS name to address |
| `chop lookup-address <address>` | Reverse lookup address to ENS name |

### Local Devnet

```bash
chop node [options]
```

| Option | Description |
|--------|-------------|
| `--port <n>` | HTTP port (default: 8545) |
| `--chain-id <n>` | Chain ID (defaults to 31337 locally or the upstream chain ID on a fork) |
| `--accounts <n>` | Number of funded accounts (default: 10) |
| `--fork-url <url>` | Fork from an RPC endpoint |
| `--fork-block-number <n>` | Pin fork to a specific block |

If startup reports `EADDRINUSE`, release the port or choose another with `chop node --port 8546`. Callers of `startRpcServer` and `startNodeServer` can handle the bind error in the Effect error channel.

The node binds to loopback and uses well-known development keys by default. It rejects browser-originated requests and request bodies over 1 MiB. It supports account funding, balance and block queries, transaction bookkeeping, snapshots, and selected Anvil-compatible methods. Its in-process execution engine runs contract creation init code (installing returned runtime bytecode), persists `SSTORE` writes, records `LOG0`–`LOG4` events in receipts and `eth_getLogs`, and serves `eth_call` reads, but implements a limited opcode subset. For installed event filters, `eth_getFilterChanges` returns each matching log once across sequential polls. Explicit block bounds are inclusive. An omitted start begins after installation, an explicit `fromBlock` can include history, and `toBlock: "latest"` follows the head. Locally mined blocks are immediately safe and final. Use a local Anvil instance for full Solidity contract execution and deployment. Full in-process EVM execution is tracked in [#30](https://github.com/evmts/chop/issues/30).

Mining from the Blocks view uses the current gas limit from Settings.
The Blocks view and the default MCP mining handler apply pending timestamp and base fee
overrides to the next block. Later blocks use the configured timestamp interval.

The packaged node tests deploy an optimized Solidity counter compiled for Shanghai both with and without the IR pipeline. They exercise function dispatch, a storage setter and getter, event emission and rollback. The interpreter exposes the contract address through `ADDRESS` and the transaction sender through `CALLER` and `ORIGIN`. The interpreter also supports `CODESIZE` and `CALLDATACOPY`. Copies zero-fill bytes past the input and charge three gas plus three per 32-byte word, rounded up. A nonempty destination must fit the 4,096-byte memory. `MSTORE8` writes the low byte at the selected offset. `MCOPY` copies from the original bytes even when ranges overlap. It charges the same per-word cost and requires both ranges to fit unless the length is zero. Integer operations include `MUL`, `DIV`, `SDIV`, `MOD`, `SMOD`, `ADDMOD`, `MULMOD` and `SGT`. Division and remainder by zero return zero. The three-operand operations reduce the full sum or product before it can wrap.

`EXP` takes the base from the top of the stack and the exponent from the next word.
It wraps results to 256 bits and returns one for a zero exponent, including zero to the power zero.
Under [EIP-160](https://eips.ethereum.org/EIPS/eip-160) it costs 10 gas plus 50 for
each significant exponent byte. For example, raising 10 to the power 18 costs 60 gas.

Packed fields support `AND`, `OR`, `XOR`, `BYTE`, `SHL`, `SHR`, `SAR` and `SIGNEXTEND`.
`BYTE` counts from the most significant byte. `SIGNEXTEND` counts from the least significant byte.
A shift of 256 or more leaves zero for logical shifts and copies the sign bit across the word for `SAR`.

`KECCAK256` hashes a slice of EVM memory, including the key and slot words Solidity uses
to locate mapping entries. It costs 30 gas plus 6 per 32-byte word rounded up, plus
memory expansion. Empty input ignores the offset and leaves the memory size unchanged.

Compact constructors can use `RETURNDATASIZE` as zero before any child call.
Under [EIP-211](https://eips.ethereum.org/EIPS/eip-211) a frame starts with an
empty return buffer. In the current single-frame interpreter, `RETURNDATACOPY`
accepts only source offset zero and size zero. The destination can be any word
and memory stays unchanged. Other source ranges halt execution.

`GAS` pushes the remaining execution budget after its own two-gas charge.
In a mined transaction the initial frame budget excludes standard intrinsic gas.
The local call and trace handlers take a frame budget directly. Other opcode
costs remain approximate, so this value can differ from a full node.

`PC` returns the byte offset of the current instruction, including any preceding PUSH data.
`MSIZE` starts at zero in each frame and reports the highest byte accessed plus one,
rounded up to a multiple of 32. Both ends of a memory move count. A zero-length
access leaves the size unchanged. Each query costs two gas. Memory expansion charges only the increase in
`3w + floor(w² / 512)` for `w` active words. This also applies to reads, logs,
returns and reverts. Reusing allocated words costs no extra expansion gas.

The devnet charges five gas for `SELFBALANCE`. It returns the same value as
`ADDRESS` followed by `BALANCE`. For example, a contract holding 7 wei
sees 12 wei during a call that sends it 5 wei from another account.
A simulated call leaves the stored balance at 7 wei.

Contracts can read `TIMESTAMP`, `NUMBER`, `CHAINID`, `BASEFEE`, `COINBASE`, `GASLIMIT` and `GASPRICE`,
so timelocks and chain-bound signatures work. The values depend on how the code runs:

| Request | Block the code sees |
|---|---|
| `eth_sendTransaction` with automatic mining | The block that includes the transaction |
| `eth_sendTransaction` with manual or interval mining | The next block as configured when the transaction is sent. The mined timestamp can be later |
| `eth_estimateGas` | The next block, including pending timestamp and base fee overrides |
| `eth_call`, `debug_traceCall` | The latest block. Mine a block after `evm_increaseTime` to move its clock |
| `debug_traceTransaction` | The values from the original execution, over current state |

`anvil_setCoinbase` sets `COINBASE` and the `miner` field of later blocks. It does not credit fees to that address.
`PREVRANDAO` and `BLOBHASH` return zero, and `BLOBBASEFEE` returns one.
`BLOCKHASH` covers the previous 256 blocks. On a fork it fails for blocks before the starting height,
because the node does not store them.

The devnet supports `TLOAD` and `TSTORE` for temporary contract state.
Each costs 100 gas. Each execution starts with zeroed transient slots, even
when permanent storage has values at the same keys. A contract can read
its own writes until the execution ends. Neither success nor revert saves
these slots to the database.

Only top-level frames run. For raw calls without a target, `ADDRESS` is zero. Omitted senders default to zero. The interpreter uses approximate gas costs and a 4 KiB memory buffer. Memory writes must fit in the buffer. Returned data is limited to 4 KiB. Truncated PUSH instructions produce a bytecode error.

`anvil_loadState` merges accounts and storage slots into the local node or fork overlay. Unmentioned slots are preserved. Bytecode must contain complete pairs of hexadecimal digits, with an optional `0x` prefix. If a value fails to decode, the entire import is discarded. Use `evm_snapshot` before importing and `evm_revert` to undo the import. A full `anvil_reset` invalidates snapshots.

A fork starts at the pinned height or the upstream height resolved at startup. The node stores a synthetic header at that height. The `earliest` tag and `anvil_reset` return to this point. Earlier blocks, receipts and logs are unavailable locally.

Local blocks use synthetic hashes based on height. Genesis retains its original hash, and newly mined blocks now use distinct values starting one higher than before. Read the hash from the block or receipt. Mining the same height after a snapshot revert reuses that height’s hash.

#### RPC diagnostics

Request logging is off by default. Run `CHOP_RPC_LOG=1 chop node 2>rpc.jsonl` to collect completion events.
Collect **stderr only**. The startup banner on stdout includes private test keys.
Filter stderr for JSON records with `event` equal to `rpc.complete` to exclude unrelated CLI warnings.

A batch with one success and one error produces one line like this even though the HTTP request succeeded.

```json
{"event":"rpc.complete","status":200,"outcome":"rpc_error","durationMs":1.25,"calls":2,"errors":1}
```

`calls` counts parsed request entries and `errors` counts JSON-RPC error responses. Invalid JSON and empty batches
have zero calls and one error. Successful requests report `ok`, HTTP failures report `http_error` and interrupted
responses report `aborted` with a null status. Events omit URLs, headers, method names, IDs, parameters, results
and error details. Unset `CHOP_RPC_LOG` and restart the node to stop logging.

### Solidity Compiler

```bash
chop compile Counter.sol --format json --optimize --optimizer-runs 200 --evm-version prague
chop compile --source 'pragma solidity ^0.8.0; contract Counter {}' --format hex
chop compile Counter.sol --watch
```

The bundled solc-js compiler builds file or inline sources without a separate compiler install. File imports must resolve within the entry file's directory. Watch mode follows the entry file and its imports, including files saved by atomic rename. Compiler warnings and errors are printed to stderr. JSON output in watch mode contains one object per successful build.

| Option | Description |
|--------|-------------|
| `--source <solidity>` | Compile inline Solidity source instead of a file path |
| `--format json\|hex\|combined` | Structured compiler output, creation bytecode, or readable ABI and bytecode |
| `--contract <name>` | Select a contract when an entry file defines several |
| `--optimize`, `--optimizer-runs <n>` | Enable the optimizer and set its runs (default 200) |
| `--evm-version <version>` | EVM target (default Prague) |
| `--watch` | Recompile changed sources until interrupted |
| `--deploy <url> --from <address>` | Submit creation bytecode from an unlocked account on a loopback development RPC after each successful compile |

Automatic deployment requires linked bytecode and a constructor with no arguments. For example, start Anvil and use one of the unlocked addresses in its startup output.

```bash
chop compile Counter.sol --contract Counter --watch --deploy http://127.0.0.1:8545 --from <address>
```

### Global Options

| Option | Description |
|--------|-------------|
| `--json, -j` | Output as JSON |
| `--rpc-url, -r` | RPC endpoint URL |
| `--help, -h` | Show help |
| `--version` | Show version |

## TUI

Run `bun dist/bin/chop.js` in a source checkout or `bun run --bun "$(command -v chop)"` after installation to open the terminal interface.

1. **Dashboard** -- Chain info, recent blocks, transactions, accounts
2. **Call History** -- Scrollable RPC call log with filters
3. **Contracts** -- Deployed contracts with disassembly and storage browser
4. **Accounts** -- Account table with balances, fund and impersonate actions
5. **Blocks** -- Block explorer with mine action
6. **Transactions** -- Transaction list with decoded calldata
7. **Settings** -- Node configuration (mining mode, gas limit, etc.)
8. **State Inspector** -- Tree browser for account storage with edit support
9. **Compiler** -- Select a Solidity file in the current directory, compile it, and inspect diagnostics, ABI, and bytecode

Press `1`–`9` to switch tabs, `?` for help, and `q` to quit. In Settings, press `g`, then `y`, to replace the ten funded test accounts and invalidate saved snapshots. Press `4` to see the new address list. In Compiler, use `j/k` to select a file and Enter to compile. Supply `--rpc-url http://127.0.0.1:8545` at TUI startup to enable `d` followed by Enter to submit the selected contract from the first unlocked account.

## MCP Server

Chop includes an [MCP](https://modelcontextprotocol.io) server for AI tool integration. Add it to your `.mcp.json`:

```json
{
  "mcpServers": {
    "chop": {
      "command": "node",
      "args": ["./node_modules/@tevm/chop/dist/bin/chop-mcp.js"]
    }
  }
}
```

Or if installed globally:

```json
{
  "mcpServers": {
    "chop": {
      "command": "chop-mcp"
    }
  }
}
```

The MCP tools `anvil_setStorageAt` and `eth_getStorageAt` and the `chop://account/{address}/storage/{slot}` resource accept the same slot keys as JSON-RPC. Use `0x` followed by 1 to 64 hex digits. For example, `0x1`, `0x01` and the 32-byte padded form all address slot one.

The MCP server exposes 33 tools, 6 resources, and 4 prompts covering all CLI functionality plus devnet control. See [SKILL.md](./SKILL.md) for the full tool list.

## Development

```bash
# Install dependencies
bun install --frozen-lockfile --ignore-scripts

# Run CLI in dev mode
bun run dev -- keccak "hello"

# Run unit and integration tests with coverage
bun run test:coverage --maxWorkers=3

# Optional live OpenChain checks for the known transfer selector and event.
# The default subprocess suite uses offline fixtures.
CHOP_TEST_OPENCHAIN_LIVE=1 bun run test src/cli/commands/bytecode.test.ts -t "chop 4byte"

# Run generated properties, process-level tests, and benchmark budgets
bun run test:property
bun run test:e2e      # needs Anvil 1.5.1 and Python 3 on PATH
bun run test:bench

# Type-check
bun run typecheck

# Lint
bun run lint

# Build
bun run build
```

### Verification and performance

| Gate | Scope | Reproduce from the repository root |
|---|---|---|
| Lean 4.35 | Theorems on transient storage isolation, memory moves, byte stores, gas bounds, initcode rounding, PUSH boundaries, log filter ranges and balance accounting during a transfer | `(cd verify/lean && lake build) && python3 verify/lean/check_axioms.py` |
| Z3 | Eleven models with satisfiable premises and no counterexample, tied to seventeen production source spans. The packed model checks BYTE, SIGNEXTEND, bit masks and wide shifts. The copy model checks memory bounds, right padding and the gas charge per word. The address model checks top-level field selection and zero extension at the final byte. | `python3 verify/smt/run_smt_suite.py && python3 verify/smt/check_mutation.py` |
| Differential fuzzing | Seed 802841 passed 4,096 Prague gas comparisons with Lean and 4,688 JUMPDEST comparisons with an independent decoder | Build the Lean oracle, then run `bun verify/fuzz/run.mjs` |
| Safety inventory | 232 reviewed runtime modules, source digests and evidence references in [SAFETY.md](SAFETY.md) | `python3 scripts/check-safety-audit.py` |
| Tests | The unit suite enforces coverage thresholds per subsystem. Separate gates exercise generated properties, packaged CLI/MCP, Anvil deployment and terminal interaction | Use the development commands above |
| Browser debugger | Component and native-bridge integration tests enforce line, statement, function and branch coverage | In `ui/`, run `npm ci --ignore-scripts && npm run test:coverage -- --run --maxWorkers=2 && npm run build` |
| Intrinsic gas benchmark | Each of 101 warm and 101 cold samples returned exactly 154,120 gas | `bun bench/intrinsic-gas.mjs` |

One four-vCPU Cloudflare run measured the following times for a 4,096-byte Prague creation transaction. Cold timings include starting Bun and importing the module. Warm timings cover a single calculator call. The harness alternates measurement order and reports milliseconds.

| Mode | Median | p95 | p99 | IQR |
|---|---:|---:|---:|---:|
| Warm | 0.049710 | 0.109880 | 0.144250 | 0.020209 |
| Cold | 12.386339 | 14.516059 | 15.631959 | 1.067960 |

### Architecture

```
bin/
  chop.ts          CLI entry point (Effect CLI)
  chop-mcp.ts      MCP server entry point (stdio transport)
src/
  cli/             Command definitions and CLI framework
  compiler/        Solidity compilation, watch mode, and loopback deployment
  handlers/        Pure business logic (Effect-based)
  procedures/      JSON-RPC procedure adapters (eth_*, anvil_*, evm_*, debug_*)
  evm/             Test interpreter and optional WASM adapter
  state/           World state, journal, account management
  blockchain/      Block store, chain management
  node/            TevmNode service layer composition
  rpc/             JSON-RPC server and method routing
  tui/             Terminal UI (OpenTUI + Dracula theme)
  mcp/             MCP server (tools, resources, prompts)
  shared/          Shared types and errors
```

Handlers are pure Effect programs that take parameters and return results. They are shared across CLI, RPC, and MCP surfaces. The `TevmNode` service composes all state, blockchain, and EVM services into a single layer.

## License

MIT

## In-memory blockchain

Before initialization, `getHead` fails with `GenesisError`. Calling `initGenesis` sets the canonical block at height zero and makes it the head. A second call fails. After a sequential block is added, `getLatestBlock` returns the current head.

The [blockchain tests](src/blockchain/blockchain.test.ts) exercise these transitions through the service. Run `bunx vitest run src/blockchain` from the repository root after installing dependencies.

Update this guide when a [linked test](.smithers/doc-tests.json) changes. [How Smithers checks changes](https://github.com/smithersai/action/blob/201f5da6e2334d60b13ad220f33c391a5403cbab/docs/impact.md)
