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
npm install -g ./tevm-chop-0.2.0.tgz
```

## Quick Start

The transfer example runs offline. It encodes a call and reads its arguments back without submitting a transaction. JSON preserves integer arguments as decimal strings, including values too large for a JavaScript number.

```bash
# Hash data
chop keccak "transfer(address,uint256)"

# Get a function selector
chop sig "transfer(address,uint256)"
# 0xa9059cbb

# Encode a call, then decode its arguments
call=$(chop calldata "transfer(address,uint256)" 0x1111111111111111111111111111111111111111 42)
chop calldata-decode "transfer(address,uint256)" "$call" --json
# {"name":"transfer","args":["0x1111111111111111111111111111111111111111","42"]}

# Read the same call one argument per line
chop calldata-decode "transfer(address,uint256)" "$call"
# transfer(address,uint256)
# 0x1111111111111111111111111111111111111111
# 42

# Convert units
chop from-wei 1000000000000000000
# 1.000000000000000000

chop to-hex 255
# 0xff

# Start a local devnet
chop node
# Listening on http://127.0.0.1:8545
# 10 funded accounts...

# Query the devnet (or any RPC)
chop balance 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 -r http://localhost:8545
chop block-number -r http://localhost:8545
```

## CLI Reference

### ABI Encoding

To try the experimental Zig executable, follow the [native ABI instructions](CONTRIBUTING.md#native-abi-commands). It supports scalar arguments. The commands below use the installed TypeScript CLI.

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

These commands require `-r <rpc-url>`. For a running `chop node`, pass `-r http://127.0.0.1:8545`.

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
| `chop logs <event-sig> [indexed-values...]` | Event logs filtered by indexed values and decoded |
| `chop gas-price` | Current gas price |
| `chop base-fee` | Current base fee |
| `chop call --to <addr> <sig> [args]` | Execute eth_call |
| `chop estimate --to <addr> <sig> [args]` | Estimate gas |
| `chop send --to <addr> --from <addr> <sig> [args]` | Send transaction |
| `chop rpc <method> [params...]` | Raw JSON-RPC call |
| `chop find-block <timestamp>` | Find block by timestamp |

An event signature must mark its `indexed` parameters. Values are matched to them in order, and `''` matches any value. Text output decodes the logs that fit the signature and have no tuples in their data, while `--json` returns the raw logs. Pass 32-byte topics instead of a signature to filter by raw topics.

```bash
# Transfers received by one address
chop logs "Transfer(address indexed from, address indexed to, uint256 value)" '' 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 \
  --address <token> --from-block 0 -r http://localhost:8545
```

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

If startup reports that the port is in use (`EADDRINUSE` on Node.js), release the port or choose another with `chop node --port 8546`. Callers of `startRpcServer` and `startNodeServer` can handle the bind error in the Effect error channel.

The node binds to loopback and uses well-known development keys by default. It rejects browser-originated requests and request bodies over 1 MiB. It supports account funding, balance and block queries, transaction bookkeeping, snapshots, and selected Anvil-compatible methods. It executes Solidity contracts in process, as described under [Contract execution](#contract-execution). For installed event filters, `eth_getFilterChanges` returns each matching log once across sequential polls. Explicit block bounds are inclusive. An omitted start begins after installation, an explicit `fromBlock` can include history, and `toBlock: "latest"` follows the head. Locally mined blocks are immediately safe and final.

Mining from the Blocks view uses the current gas limit from Settings.
The Blocks view and the default MCP mining handler apply pending timestamp and base fee
overrides to the next block. Later blocks use the configured timestamp interval.

#### Contract execution

`chop node`, the TUI and the MCP server run contracts on [EthereumJS](https://github.com/ethereumjs/ethereumjs-monorepo),
a complete JavaScript EVM that needs no native binary. Prague rules apply by default. Contracts can call and create
other contracts, use every opcode and precompile, emit logs from nested calls and
recover from a callee's revert. Gas matches a real node, including warm and cold access, refunds and memory growth.
The test suite sends the same Solidity workload to Chop and Anvil and requires equal status, gas, logs, addresses,
storage, balances and return data.

- A failed transaction gets a receipt with status `0x0`. `REVERT` keeps the unspent gas. Any other failure uses all of it.
- `eth_call` and `eth_estimateGas` return revert data in the error's `data` field with code 3. The message includes the
  reason if the contract gave one. A rejected transaction returns -32003, and an invalid parameter -32602.
- `eth_estimateGas` returns the smallest gas limit that succeeds. That can exceed the gas used, because a call
  forwards at most 63/64 of the remaining gas and refunds arrive at the end. The search stays within the
  request's `gas` and the block gas limit.
- Calls and call traces use at most 50,000,000 gas. A transaction with a `gas` value above the block gas limit is
  rejected before it runs.
- `debug_traceTransaction` replays the original execution against the state it read, even after later transactions.
  Its `gas` equals `gasUsed` in the receipt. Traces hold every step in memory, so trace long loops with a low `gas`.
- The debug methods accept two tracers in Geth's format. `callTracer` (`onlyTopCall`, `withLog`) returns the tree of
  calls with decoded revert reasons. `prestateTracer` (`diffMode`, `disableCode`, `disableStorage`, `includeEmpty`)
  returns accounts and slots before the transaction, or what changed. It leaves out the block producer. Any other
  tracer returns error -32602. With a tracer, `debug_traceCall` includes intrinsic gas, and a call without `to`
  creates a contract. A trace holds at most 64 MiB of calls.
- `eth_sendRawTransaction` accepts signed legacy, access-list, fee-market and set-code (EIP-7702) transactions from any
  funded account. It rejects blob transactions, and a chain ID that differs from the node's.
- `authorizationList` makes accounts delegate to a contract. `eth_sendTransaction`, `eth_call`, `eth_estimateGas`,
  `eth_createAccessList` and `debug_traceCall` accept it. As on mainnet, a delegation stays when its transaction
  reverts, and an authorization with a wrong nonce, chain or signature has no effect.
- A transaction whose nonce is above the account's next one waits in the pool. It runs in a block of its own once the
  transactions before it have arrived. `txpool_content` lists it as queued. Sending the same nonce again with a higher
  fee cap and a higher tip replaces it.
- `eth_sendTransaction` signs with the sender's development key, so the hash and signature are those of a real
  transaction. It creates a type 2 transaction unless the request has a `gasPrice` or a `type`. An impersonated
  account has no key, so its transactions have a zero signature.
- `personal_sign`, `eth_sign`, `eth_signTypedData_v4` and `eth_signTransaction` sign for the addresses in
  `eth_accounts`. The same request gives the same signature as Anvil.
- `eth_createAccessList` lists the accounts and storage slots a transaction touches, and its `gasUsed` is what the
  transaction costs with that list. If the transaction reverts, the result has an `error` and the partial list, as in
  Geth. Sends, calls and estimates accept an `accessList`.
- `eth_call` without `to` runs `data` as code and returns its output. Omitted addresses read as zero.
- Simulated transfers fail when the caller cannot fund them.
- `eth_simulateV1` runs lists of calls in blocks that do not exist yet, each on the state the previous ones left. It
  builds on the block you name and stores nothing. Without `validation`, calls are free and need no matching nonce.
  `traceTransfers` lists transfers of ether as logs of the token `0xeeee…eeee`. One request can span 256 blocks and
  use 50,000,000 gas. Defaults and error codes follow Geth.
- `eth_call`, `eth_estimateGas`, `eth_createAccessList` and `debug_traceCall` accept state overrides (`balance`,
  `nonce`, `code`, `state` and `stateDiff`) and block overrides, with Geth's names and argument positions. A field
  that the node cannot apply, such as `movePrecompileToAddress`, returns error -32602.

Requests for state accept a block: a tag, a number, or an EIP-1898 object with `blockNumber` or `blockHash`. They read
the state after that block, including changes from methods such as `anvil_setBalance` made before the next block. The
node keeps the state of every block since it started or was last reset. Any other block returns error -32602.

The values contracts read from the block depend on how the code runs:

| Request | Block the code sees |
|---|---|
| `eth_sendTransaction` with automatic mining | The block that includes the transaction |
| `eth_sendTransaction` with manual or interval mining | The next block as configured when the transaction is sent. The mined timestamp can be later |
| `eth_estimateGas`, `eth_createAccessList` | The next block, including pending timestamp and base fee overrides. With an earlier block argument, that block |
| `eth_call`, `debug_traceCall` | The requested block, or the latest one. Mine a block after `evm_increaseTime` to move its clock |
| `debug_traceTransaction` | The values from the original execution |

The clock follows real time plus an offset. `evm_increaseTime` and `anvil_setTime` move it. A block with an explicit
timestamp, from `evm_setNextBlockTimestamp` or `evm_mine`, moves it too, and later blocks continue from there.
`anvil_mine` with an interval advances the clock by that many seconds before each block.

`anvil_setCoinbase` sets `COINBASE` and the `miner` field of later blocks. It does not credit fees to that address.
`PREVRANDAO` and `BLOBHASH` return zero, and `BLOBBASEFEE` returns one. Block overrides can replace all of these but `BLOBHASH`.
`BLOCKHASH` covers the previous 256 blocks. On a fork it fails for blocks before the starting height,
because the node does not store them.

`anvil_loadState` merges accounts and storage slots into the local node or fork overlay. Unmentioned slots are preserved. Bytecode must contain complete pairs of hexadecimal digits, with an optional `0x` prefix. If a value fails to decode, the entire import is discarded. Use `evm_snapshot` before importing and `evm_revert` to undo the import. A full `anvil_reset` invalidates snapshots.

A fork starts at the pinned height or the upstream height resolved at startup. The node stores a synthetic header at that height. The `earliest` tag and `anvil_reset` return to this point. Earlier blocks, receipts and logs are unavailable locally. Development accounts start with 10,000 ETH, no code and their upstream nonce, so a deployment does not reuse an address.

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
| Safety inventory | 233 reviewed runtime modules, source digests and evidence references in [SAFETY.md](SAFETY.md) | `python3 scripts/check-safety-audit.py` |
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
  evm/             EthereumJS execution, test interpreter and optional WASM adapter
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
