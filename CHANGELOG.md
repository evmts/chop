# Changelog

## [Unreleased]

### Added

- The devnet runs complete Solidity contracts on EthereumJS. Contracts can call and create other contracts, use precompiles, selfdestruct, emit logs from nested calls and use more than 4 KiB of memory. Gas follows Prague rules, including warm access and refunds. An automated test compares results with Anvil.
- `eth_sendRawTransaction` runs signed legacy, access-list, fee-market and set-code transactions, so wallets and scripts can use their own keys. It answered "not yet implemented" before. Blob transactions are rejected.
- `eth_createAccessList` returns the accounts and storage slots a transaction touches and the gas it uses with that list. `eth_sendTransaction`, `eth_call`, `eth_estimateGas` and `debug_traceCall` apply an `accessList`. They ignored it before.
- `personal_sign`, `eth_sign`, `eth_signTypedData_v4` and `eth_signTransaction` sign with the development accounts, so permits, sign-in messages and offline transactions work. Signatures match Anvil's.
- Set-code transactions (EIP-7702) run, from `eth_sendRawTransaction` and `eth_sendTransaction`. Calls, estimates and traces accept an `authorizationList`, which viem and account-abstraction tools send
- `debug_traceCall`, `debug_traceTransaction`, `debug_traceBlockByNumber` and `debug_traceBlockByHash` support `callTracer` and `prestateTracer`, and reject other tracers. They ignored the `tracer` option before and returned opcode steps. The block methods also accept block tags
- `eth_simulateV1` runs calls in a series of blocks that do not exist yet, with overrides, transfer logs and optional validation. The `simulateCalls` and `simulateBlocks` actions of viem use it.
- New methods: `eth_getBlockReceipts`, `eth_getRawTransactionByHash`, `eth_getFilterLogs`, `eth_syncing`, `eth_blobBaseFee`, `eth_getUncleCountByBlockNumber`, `eth_getUncleCountByBlockHash`, `txpool_status`, `txpool_content`, `txpool_inspect`, `anvil_addBalance`, `anvil_getAutomine`, `anvil_getIntervalMining`, `anvil_setTime`, `evm_setTime` and `evm_setAccountNonce`.
- `eth_call`, `eth_estimateGas`, `eth_createAccessList` and `debug_traceCall` apply state overrides (`balance`, `nonce`, `code`, `state`, `stateDiff`) and block overrides. A field they cannot apply fails the request. They ignored overrides before.

### Changed

- The node signs the transactions it sends for its accounts. Their hash and signature are those of the signed bytes. Before, the hash was the sender and nonce, and the signature was zero. A transaction from an impersonated account keeps a zero signature.
- `eth_sendTransaction` creates a fee-market (type 2) transaction unless it has a `gasPrice` or a `type`. It created a legacy one before. A `maxPriorityFeePerGas` without a `maxFeePerGas` is now paid.
- `eth_sendTransaction` rejects a blob transaction, a `chainId` of another chain, and a priority fee above the maximum fee. It ignored these before.
- A transaction whose nonce is above the account's next one waits in the pool until the ones before it arrive. `eth_sendRawTransaction` rejected it before, so wallets that send in parallel failed at random. `eth_sendTransaction` ran it at once and skipped the nonces in between.
- A waiting fee-market transaction shows its fee cap as `gasPrice`, as in Geth.
- `eth_estimateGas` returns the smallest gas limit that succeeds, which can exceed the gas used.
- `debug_traceTransaction` replays the original execution against the state it read. Its `gas` matches the receipt, and a call step's `gasCost` includes the gas it forwards, as in Geth.
- Calls and call traces use at most 50,000,000 gas. Estimates stay within the block gas limit, and `gas` in `eth_estimateGas` now covers the intrinsic cost.
- A transaction with a `gas` value above the block gas limit is rejected before it runs.
- A rejected transaction returns error -32003, and a wrong address, block tag, signer or signed transaction returns -32602. All of these returned -32603. Messages use the words that viem and ethers look for, such as `nonce too low`, and no longer start with the name of an internal type.
- A call or an estimate that reverts names the reason: `execution reverted: nope`. A reverting `eth_estimateGas` returns code 3 with the revert data, so clients can decode custom errors. It returned -32603 without data before.
- `eth_call` and `debug_traceCall` reject a transfer that the caller cannot fund, and reject malformed addresses.

### Fixed

- The experimental Zig ABI commands now honor declared types and argument counts. Previously they guessed types from the number of commas, which could silently encode the wrong value. Malformed signatures, invalid widths and nameless calldata now fail. Selectors ignore whitespace and return types. Native decoding now prints values from canonical parameter data. See [native ABI commands](CONTRIBUTING.md#native-abi-commands) for limits and JSON fields.

- Gas refunds can bring a transaction below its intrinsic gas. Only the calldata floor limits them. With an access list for a slot that the transaction cleared, `gasUsed` was too high.
- State requests use their block argument: `eth_call`, `eth_getBalance`, `eth_getCode`, `eth_getStorageAt`, `eth_getTransactionCount`, `eth_estimateGas`, `eth_createAccessList` and `debug_traceCall`. They always answered for the latest state before, whatever block was asked for. A block that the node does not have returns error -32602.
- A transaction of type 1 or 2 always has an `accessList`. Without it, Foundry did not recognize the transaction and `cast run` failed with "lack of funds".
- `evm_mine` applies its timestamp, and `anvil_mine` its interval. Both were ignored, so time-dependent code ran at the wrong time.
- The clock continues from an explicit block timestamp. After a jump far ahead, `evm_increaseTime` had no effect and later blocks were one second apart.
- `evm_setNextBlockTimestamp` rejects a time that is not later than the latest block. It produced a block older than its parent.
- A pending transaction filter returns each transaction once. It repeated waiting transactions on every poll and missed those that were already mined.
- `eth_feeHistory` returns the tips at the requested reward percentiles. `reward` was always empty.
- A request with invalid parameters, such as different `data` and `input`, returns error -32602 instead of -32603.
- Blocks report the `logsBloom` of their transactions. It was always zero, so an indexer could skip a block with events.
- Receipts include `logsBloom`. `cast send` could not read a receipt without it.
- `chop resolve-name` reports a missing resolver on a chain without ENS. It printed `0x` as the address before.
- Simultaneous RPC requests and MCP tool calls that change the node run one at a time, so none is lost. `eth_call` never sees part of a transaction, and interval mining never cuts into one.
- A failed read from a fork's upstream fails the request. It could mine a failed transaction before.
- Development accounts on a fork start at their upstream nonce. They started at zero, so a deployment could target an address already used upstream.

## [0.2.0] - 2026-12-28

### Added

- The devnet runs more Solidity bytecode: `KECCAK256`, `EXP`, signed and unsigned integer arithmetic, packed-field operations, `MSTORE8`, `MCOPY`, `CALLDATACOPY`, `CODESIZE`, `TLOAD`, `TSTORE`, `SELFBALANCE`, `GAS`, `PC` and `MSIZE`. Compact constructors can use `RETURNDATASIZE` as zero.
- Contracts can read block, chain and fee values: `TIMESTAMP`, `NUMBER`, `CHAINID`, `BASEFEE`, `COINBASE`, `GASLIMIT`, `GASPRICE` and `BLOCKHASH`. Timelocks and chain-bound signatures work. `PREVRANDAO` and `BLOBHASH` return zero, and `BLOBBASEFEE` returns one.
- `CHOP_RPC_LOG=1 chop node` writes one JSON record to stderr for each completed RPC request. Records leave out URLs, parameters and results.

### Fixed

- `chop node` reports a port that is already in use instead of failing silently, and library callers can handle the error.
- Memory expansion charges only the added words. Contracts that reuse memory cost less gas than in 0.1.0.
- Mining several blocks at once carries pending transactions that do not fit into the later blocks.
- Blocks mined from the terminal UI, and blocks mined with default settings, use the configured gas limit, timestamp and base fee.
- `evm_revert` undoes `anvil_loadState` imports. An import with one invalid value changes nothing.
- Installed log and block filters return blocks mined after a snapshot revert.
- `eth_estimateGas` charges 25,000 gas for each EIP-7702 authorization, and an empty contract creation costs its intrinsic 53,000 gas.
- The Solidity compiler's watch mode retries a file that is briefly missing while an editor replaces it.
- Contract deployment rejects malformed JSON-RPC replies instead of reporting them as node errors.
- `anvil_setCoinbase` sets the `miner` field of later blocks and rejects malformed addresses. It had no effect before.
- `web3_clientVersion` reports the installed version. It was fixed at `chop/0.1.0`.
- MCP storage tools accept the same slot formats as the RPC methods.
- Hex input with an invalid digit is rejected instead of being read as zero.
- Signature lookups reject malformed results from the lookup service.
- The terminal UI help screen captures its own input, and the arrow keys move within the current view.

## [0.1.0] - 2026-12-26

First release. See the [release notes](https://github.com/evmts/chop/releases/tag/v0.1.0).

[0.2.0]: https://github.com/evmts/chop/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/evmts/chop/releases/tag/v0.1.0
