# PORT-4249: gas bounds proved for a developer's own bytecode

`verify/lean` proves six facts about formulas. This experiment proves something about the
contract you give it: for every caller, value, calldata and storage, a call halts without a
fault and spends no more than the printed amount of gas.

```
$ echo "602a60005500 -" | lean/.lake/build/bin/chopcert bound
ok 22106 never-reverts
```

The input is runtime bytecode and an optional function selector. A gas limit of the bound plus
2300 is always enough. (Transaction gas and any calldata floor are extra; see `chopcert txgas`.)
When the tool cannot cover every input it prints `none` and the reason.

## What is proved, and what is tested

Proved in Lean, using only `propext`, `Classical.choice` and `Quot.sound`:

- `certify_sound`: every certified bound holds for every run of the EVM model in `Machine.lean`.
- `jumpMask_spec`: jump analysis finds exactly the JUMPDEST bytes that start an instruction.
- `Tx.maintained_standard_shortfall`: the maintained gas model is 12500 gas short per EIP-7702
  authorization, compared with the EIP's `PER_EMPTY_ACCOUNT_COST` of 25000.

Tested, not proved:

- That the model matches a real EVM (`certify.mjs`, step by step against `@ethereumjs/evm`).
- That transaction gas matches the protocol (`txgas.mjs`, execution-spec-tests v5.0.0).
- That Chop's TypeScript agrees with either (`chop.mjs`, `txgas.mjs`).

The `chopcert` program also relies on the Lean compiler. `kernel.mjs` removes that reliance for a
given contract by replaying its bound in the Lean kernel.

## Assumptions

- Prague prices, a plain (not static) call to existing code, and calldata as the only input.
- Calls, contract creation, copies, EXP, transient storage and some other opcodes are refused.
- Memory offsets, sizes and jump targets must not depend on input. Loops on input are refused.
- Storage writes are priced at 22100 each, so bounds are loose when a slot is already warm.

## Run

Lean 4.35.0 must be on `PATH`. From this directory:

```
(cd lean && lake build)
npm install --ignore-scripts
node test/certify.mjs
node test/kernel.mjs
node test/mutate.mjs
FIXTURES=/path/to/fixtures node test/txgas.mjs
(cd ../.. && bun experiments/PORT-4249/test/chop.mjs)
```

`FIXTURES` is the unpacked `fixtures_stable.tar.gz` from execution-spec-tests v5.0.0. The last
command needs Chop's own dependencies installed.
