# PORT-4239: completion that is computed, not claimed

Experiment for `scripts/chop-workflow`, based on `ea9360ce1f285c2147d48a23c9946cb9db4c3025`. Nothing in the product imports it.

**Decision: EXPERIMENT.** Do not port or repair the old workflow. Trial the evidence gate and the engine it certifies.

## Why the workflow matters to a chop user

`scripts/chop-workflow` is the model-driven loop written to build chop. It is internal and no longer usable:

- `run.sh` exits 1, because it starts `../../smithers/src/cli/index.ts`, which is not in the repository. Its dependency `file:../../../smithers` does not resolve either.
- It is not in the npm package, and CI, `package.json` and the docs do not call it. `.smithers/workflows` now holds the scheduled jobs.
- `docs/tasks.md`, its stopping condition, has 258 of 260 boxes ticked. The other two are demo GIFs and `npm publish`.

One of the ticked boxes says "deploy contract, call contract, correct return". On `chop node` that fails for every compiled Solidity contract tried here. The workflow never reads its own `testsPassing` and `allPass` fields, so it cannot notice. The README does disclose the limited opcode subset and sends users to Anvil (issue #30).

The unmet job is therefore: **run my compiled contract on `chop node`, and tell me beforehand if it will not work.**

## Options compared

| User-visible outcome | Today | Best fix of the current approach | This experiment |
|---|---|---|---|
| What decides "complete" | model statements | the repository's own tests | behaviour compared with a reference EVM |
| Its verdict on today's node | complete | complete, except 4 tests that need a blocked website | not complete |
| Corpus functions that work on the node | 0 of 42 | 0 of 42 | 38 of 42 |
| Functions of a contract outside the corpus | 0 of 11 | 0 of 11 | 11 of 11 |
| Says which functions of my file will run | no | no | yes, in about 2 s for 151 interactions |

The first row of verdicts comes from replaying the unmodified `workflow.tsx` with canned answers. It announces "Project complete!" even when the agents report failing tests and every review rejects.

## Parts

- `engine.ts`: EVM engine written from scratch. `devnet.ts` puts it behind chop's existing engine interface; the server, state, mining and receipts stay chop's own.
- `reference.ts`: the referee, `@ethereumjs/evm`. `scenarios.ts` also has hand-written expectations that check the referee.
- `verify.ts`, `gate.ts`: run scenarios over JSON-RPC, compare results, status, events, addresses and storage, and order the missing opcodes by what they unlock.
- `certify.ts`: the same check for any Solidity file, with inputs generated from its ABI.
- `replay/`: local stand-ins for running the original workflow without models, providers or subprocesses.

## Run it

From the repository root, then this directory:

```bash
bun install --frozen-lockfile --ignore-scripts
cd experiments/PORT-4239
bun install --ignore-scripts --no-save
bun test
bun gate.ts today        # exit 1: not complete
bun gate.ts candidate    # exit 1: not complete, four functions named
bun certify.ts today contracts/Unseen.sol
bun certify.ts candidate contracts/Unseen.sol
bun replay/run.ts
bun bench.ts
```

## Latency

Medians from two runs on a shared 4-vCPU Linux machine, Bun 1.4.5. Load average was about 2, so small differences are noise.

| Input | Today | Candidate | `@ethereumjs/evm` |
|---|---|---|---|
| `eth_call`, return a constant | 0.15, 0.14 ms | 0.13, 0.14 ms | not measured |
| `eth_call`, loop until 2,000,000 gas is spent | 105, 111 ms | 86, 99 ms | not measured |
| Sort 8 numbers in Solidity, engine only | cannot run | 0.49, 0.49 ms | 1.16, 1.04 ms |
| Sort 200 reversed numbers, engine only | cannot run | 175, 159 ms | 469, 482 ms |

The `@ethereumjs/evm` figures include a small amount of state set-up per call.

## Correctness evidence

- 1,500 seeded random programs match the reference on status, output, exact gas before refunds, events and written storage.
- Bytecode from chop's own packaged test gives equal results on both engines.
- Eight deliberately broken engines are all detected. An early corpus missed one, a nested revert that kept its writes, and gained a scenario for it.
- A wrong hand-written expectation stops the run. Functions that only ever revert are reported as "only reverts", not as working.

## Limits

- Contract creation from a contract, nested ETH transfers, SELFDESTRUCT, CALLCODE, tracing and precompiles other than SHA-256 and identity are refused by name. The first three need chop's host interface to persist account changes.
- Gas refunds are not applied. Coinbase and prevrandao are zero. Calls see the next block's number and time.
- chop's `eth_call` returns revert data as a normal result. The gate detects reverts through `eth_estimateGas`; users still cannot see them.
- Not measured: fork mode, macOS, Node.js, Anvil, the upstream guillotine-mini WASM binary (absent from this repository), and real third-party contracts.
- The workflow stand-in follows how `workflow.tsx` uses `smithers`. The original runtime was not available to compare.

## What would change the decision

**SWITCH** `chop node` to this engine if, with account changes persisted, all of these hold:

1. All 42 corpus functions pass and all eight broken engines are still detected.
2. At least 95% of functions certify across 50 contracts supplied by chop users.
3. p95 for a simple `eth_call` is no worse than today's.

**STAY** if the guillotine-mini engine passes the same gate first, or if fewer than 80% of those functions certify. The gate is useful for judging either engine.
