# CREATE2 release gate

Harborline (a made-up company) publishes its contract addresses before it deploys. It uses CREATE2 through a shared factory, so each contract gets the same address on every chain, as long as the factory, the salt and every byte of init code stay the same.

That is easy to break by accident. Compiler settings, constructor arguments, the source file name and even comments all feed the address. `PayoutLimiter` also takes the address of `FeeSchedule` as a constructor argument, so moving one moves both.

This gate recomputes the addresses with chop and compares them with a reviewed lock file. Run it in CI and before you deploy.

## Run it

Do the [setup](../README.md#setup) once. Then, from the repository root:

```bash
npm run --silent gate
```

```text
ok      FeeSchedule 0x7e701388B5615A317D37997208749D126F979996
ok      PayoutLimiter 0x660bc4620773c5a22DA7c78971BeA7B43e317842
ok      harbor-l1 (prague) runs every opcode used
ok      quay-rollup (paris) runs every opcode used
PASSED  2 addresses match (solc 0.8.39, paris, 200 optimizer runs)
```

To get the transactions to sign, ask for the plan. It is printed only when the gate passes.

```bash
npm run --silent gate -- --plan > plan.json
```

Each entry goes to the factory with `salt + init code` as its data. Send them in order with any signer.

## Break it

In `release.json`, change `"evmVersion": "paris"` to `"evmVersion": "prague"`. Prague is also what `chop compile` uses when `--evm-version` is left out. Run the gate again. It exits 1:

```text
CHANGED compiler.evmVersion: paris -> prague
MOVED   FeeSchedule
        locked   0x7e701388B5615A317D37997208749D126F979996
        computed 0xF8Fe9cb2f268a0998c1eAF9698035340b367Ce91
        because  creation code changed
MOVED   PayoutLimiter
        locked   0x660bc4620773c5a22DA7c78971BeA7B43e317842
        computed 0x9c4D1209756ABD82501ecD8B72b0E92D79aa2736
        because  creation code changed
        because  feeSchedule: 0x7e701388B5615A317D37997208749D126F979996 -> 0xF8Fe9cb2f268a0998c1eAF9698035340b367Ce91
BLOCKED quay-rollup runs paris, but FeeSchedule uses PUSH0 and PayoutLimiter uses PUSH0
FAILED  do not deploy this release
fix     Set compiler.evmVersion to paris in release.json. --update refuses while a target is blocked.
```

Accepting the new addresses would not help here: `quay-rollup` cannot execute `PUSH0`, so the deployments would revert there.

## Recover

Set `evmVersion` back to `paris` and run the gate again. It prints the passing output above.

If you meant to move an address, for example after editing a contract, accept it and commit the lock file change for review:

```bash
npm run gate -- --update
```

## Use it for your contracts

Edit `release.json`, put the sources in `contracts/`, and run `--update` once.

- `args` holds constructor arguments as strings, in order. `"@FeeSchedule"` means the computed address of a contract listed earlier.
- `saltLabel` is hashed with `chop keccak` to get the salt. Change the label to move a contract on purpose.
- `targets` lists each chain with the newest hard fork it supports: `paris`, `shanghai`, `cancun` or `prague`.
- Addresses must be checksummed, and booleans must be `true` or `false`. At the tested commit, `chop abi-encode` pads a truncated address and encodes `True` as false without an error, so the gate rejects both itself.

## Limits

- The gate predicts addresses and does not deploy. `chop node` implements too few opcodes to run compiled Solidity ([chop#30](https://github.com/evmts/chop/issues/30)).
- It does not check that the factory exists on your target chains.
- Struct constructor arguments and contracts that need library linking are not supported.
