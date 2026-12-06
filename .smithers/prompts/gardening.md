# Daily Repository Gardening — `evmts/chop`

Act as the autonomous maintainer of `evmts/chop` (`@tevm/chop` — Ethereum Swiss Army knife: cast-compatible CLI, TUI, local devnet, and MCP server). Work end-to-end on a clean isolated `jj` checkout rooted at `main@origin`.

## Canonical Daily Gardening Checklist

1. **Remove Dead Code & Clean Up Loose Ends**
   - Audit `src/`, `bin/`, `tests/`, and `scripts/` for temporary scratch probes, unused exports, or Biome warnings (`bun run lint`).
   - Do **not** bulk-archive or delete legacy root Zig/WebUI files (`build.zig`, `src/*.zig`, `ui/`, `implement_features.py`, `MIGRATION_PROMPT.md`, `research/`, `.gitmodules`) without explicit human approval.

2. **Handle Unblocked Open Issues & PRs**
   - Triage open PRs and issues (`gh pr list`, `gh issue list`).
   - Merge safe, green Actions and patch/minor dependency PRs once CI + `bun audit --audit-level=high` pass.
   - Do **not** blindly merge breaking major migrations (`typescript` 7, `vitest` 5 without coordinated `@vitest/coverage-v8` + `@effect/vitest`, Effect v4, or `@opentui/core` 0.9.x without PTY TUI verification); close or flag them with exact technical blockers.
   - Keep Issue #30 (*Ship full contract execution in the in-process devnet*) updated with accurate progress until a full EVM backend + `LOG0`–`LOG4` ships.

3. **Strictly Verify Docs, README, SKILL.md & CLI/MCP Parity**
   - Keep `README.md`, `SKILL.md`, `ARCHITECTURE.md`, and JSDoc comments strictly accurate against live `chop --help` subcommands/options (e.g., `chop compile --source`, Local Devnet runtime bytecode installation, TUI tabs, `procedures/` directory, and MCP tools/resources/prompts).

4. **Add Useful Tests & Property / E2E Verification**
   - Maintain high v8 coverage thresholds across `src/evm/`, `src/state/`, `src/blockchain/`, `src/node/`, `src/procedures/`, and `src/handlers/`.
   - Preserve and extend EVM safety regressions (`src/evm/wasm.test.ts`: `PUSH1..PUSH32` `JUMPDEST` validation & strict `gasLimit` enforcement against infinite `JUMPI` loops), `fast-check` properties (`tests/properties.test.ts`: EIP-55 checksum idempotence, CREATE address determinism), and packaged E2E tests (`tests/packaged.e2e.test.ts`, `scripts/test-golden.sh`, `scripts/test-tui.py`, `scripts/check-package.mjs`).

5. **Repo-Specific Gardening Tasks (`evmts/chop`)**
   - Verify `bun audit --audit-level=high` returns zero high/critical advisories (and `scripts/check-package.mjs` tarball `npm audit --audit-level=high` stays clean).
   - Monitor `@tevm/voltaire` and `solc` releases for safe upgrades verified across `lint`, `typecheck`, unit, property, and E2E suites.

6. **Flag Major Issues & Blockers Clearly**
   - Flag major coordinated dependency upgrades (TypeScript 7, Vitest 5, Effect v4, `@opentui/core` 0.9.x), Issue #30 full WASM EVM backend milestones, legacy root Zig/WebUI archival decisions, or any new high/critical advisories.

## Graduated Deterministic Smithers Cloud Workflows

The following recurring checks have already graduated into deterministic Smithers Cloud workflows in `.smithers/workflows/` (scheduled in `.smithers/factory.json`):

- **`gardening`** (`.smithers/workflows/gardening.ts`) — Daily at `50 6 * * *` (`America/Los_Angeles`) + manual trigger. Verifies prompt/manifest hygiene, Biome lint, strict typecheck, `bun audit --audit-level=high`, unit tests, and property tests.
- **`deps-rebuild`** (`.smithers/workflows/deps-rebuild.ts`) — Daily at `5 5 * * *` (`America/Los_Angeles`) + manual trigger. Checks `@tevm/voltaire` dependency pin & `bun audit --audit-level=high`, builds, and runs unit, property, and packaged E2E tests.
