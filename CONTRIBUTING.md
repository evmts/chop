# Contributing to Chop

The root TypeScript package contains the current CLI, development node, OpenTUI interface, and MCP server. Build and test it with Node.js 26.15.1, Bun 1.4.5, Anvil 1.5.1, and Python 3. Anvil and Python are used by the end-to-end tests.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run lint
bun run typecheck
bun run test:coverage --maxWorkers=3
bun run test:property
bun run test:e2e
bun run test:bench
bun audit --audit-level=high
```

Place unit and integration specifications next to their TypeScript modules. The property suite in `tests/properties.test.ts` uses generated inputs with reproducible fast-check seeds. The packaged end-to-end suite starts real CLI and MCP processes and deploys a compiled contract to a disposable Anvil instance. A terminal smoke test drives the packaged TUI through regeneration and compilation. Benchmark tests enforce startup, ABI, hashing, local call, and bundle-size budgets.

Update the CLI golden fixtures after intentional changes to help output or formatting.

```bash
bash scripts/update-golden.sh
bash scripts/test-golden.sh
```

Commit `bun.lock` alongside dependency changes. For release artifacts and workflow details, see [Release Guide](./RELEASE_GUIDE.md) and [CI and security](./.github/CICD.md).

## Native ABI commands

The experimental Zig handlers in [abi.zig](src/cli/commands/abi.zig) use the Voltaire revision pinned by this checkout. The npm package still runs the TypeScript CLI.

Use Zig 0.15.1. From a fresh checkout with an empty or missing `voltaire/` directory, fetch only that pinned source tree, then run the command tests.

```sh
revision=$(git rev-parse HEAD:voltaire)
mkdir -p voltaire
curl -fLsS "https://codeload.github.com/evmts/voltaire/tar.gz/$revision" -o voltaire.tar.gz
tar -xzf voltaire.tar.gz -C voltaire --strip-components=1
rm voltaire.tar.gz
sh scripts/zig-cli.sh test
sh scripts/zig-cli.sh test -O ReleaseSafe
```

If the pinned submodule is already populated, run just the final two commands. The tests exercise the real CLI handlers, argument parsing, exit status and both output streams, without building the TUI or requiring `libvaxis` and `guillotine`.

To try the command dispatcher on its own, build a separate executable. This leaves the installed `chop` command unchanged. Running without a command or requesting `tui` exits with a diagnostic.

```sh
sh scripts/zig-cli.sh build -O ReleaseSafe
zig-out/bin/chop-native calldata 'totalSupply()(uint256)'
# 0x18160ddd
call=$(zig-out/bin/chop-native calldata 'transfer(address,uint256)' 0x1111111111111111111111111111111111111111 42)
zig-out/bin/chop-native calldata-decode 'transfer(address,uint256)(bool)' "$call" --json
# {"name":"transfer","args":["0x1111111111111111111111111111111111111111","42"]}
data=$(zig-out/bin/chop-native abi-encode '(int8,bool)' -1 true)
zig-out/bin/chop-native abi-decode '(int8,bool)' "$data" --json
# {"result":["-1","true"]}
```

For a comparison with the TypeScript CLI, keep the ReleaseSafe binary above, run `bun install --frozen-lockfile --ignore-scripts` in the root, then run `node scripts/test-calldata.mjs`. The script calls both executables for each case and compares the full encoded call and the decoded text and JSON. It runs offline after installation and needs no RPC connection.

- `abi-encode` reads the first group in a signature. `calldata` also requires a name. Function names start with an ASCII letter or underscore and may also contain digits after the first character. The selector uses the canonical input list, so `transfer(address, uint)(bool)` has the same selector as `transfer(address,uint256)`.
- `abi-decode` reads the second group when it contains at least one type. Otherwise it reads the first. Supply parameter data without a selector. Text mode prints one value per line. JSON mode returns an array of strings under `result`, preserving all integer digits. The native encoding commands retain the keys `encoded` and `calldata`.
- `calldata-decode` (alias `cdd`) takes a named signature and the full call. It verifies the first four bytes against the canonical signature, then decodes the inputs even when a return type is present. Text output starts with the canonical signature followed by one line per argument. Use `--json` to preserve embedded newlines. A selector mismatch exits with status 1 and no standard output. To try it, use `approve(address,uint256)` with the same `"$call"` above.
- Use `address`, `bool` (`true`, `false`, `1`, `0`), UTF-8 `string`, dynamic `bytes`, or fixed bytes of length 1, 2, 3, 4, 8, 16 or 32. Signed and unsigned integer widths are 8, 16, 32, 64, 128 and 256. `int` and `uint` expand to 256 bits. Use decimal integers or unsigned hexadecimal notation with a `0x` prefix. Addresses and byte strings use whole hexadecimal bytes.
- Unknown types, malformed groups, out-of-range numbers, invalid padding, gaps, overlapping tails and trailing data are errors. Keep using the TypeScript CLI for arrays and packed encoding. The native parser accepts scalar types without parameter names or tuples.
