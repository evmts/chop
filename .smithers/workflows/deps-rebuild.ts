import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const voltaireAndAudit = CiJob.make("voltaire-and-audit", {
  steps: [
    {
      name: "check-voltaire-pin",
      run: "node -e 'const p = JSON.parse(require(\"node:fs\").readFileSync(\"package.json\", \"utf8\")); const v = p.dependencies?.[\"@tevm/voltaire\"]; if (!v) { console.error(\"Missing @tevm/voltaire dependency\"); process.exit(1); } console.log(\"@tevm/voltaire =\", v, \"solc =\", p.dependencies?.solc);'",
      timeoutSeconds: 60,
    },
    {
      name: "install-and-audit",
      run: "bun install --frozen-lockfile --ignore-scripts && bun audit --audit-level=high",
      timeoutSeconds: 240,
    },
    {
      name: "lint-typecheck-build",
      run: "bun run lint && bun run typecheck && bun run build",
      timeoutSeconds: 240,
    },
  ],
})

const unitPropertyE2e = CiJob.make("unit-property-e2e", {
  needs: ["voltaire-and-audit"],
  steps: [
    {
      name: "install-deps",
      run: "bun install --frozen-lockfile --ignore-scripts",
      timeoutSeconds: 240,
    },
    {
      name: "unit-and-property",
      run: "bun run test && bun run test:property",
      timeoutSeconds: 300,
    },
    {
      name: "packaged-e2e",
      run: "bun run build && bunx vitest run tests/packaged.e2e.test.ts && node scripts/check-package.mjs && if command -v python3 >/dev/null 2>&1; then python3 scripts/test-tui.py; else echo 'SKIP: python3 unavailable for PTY smoke'; fi",
      timeoutSeconds: 360,
    },
  ],
})

export default Flow.make("deps-rebuild", {
  description:
    "Daily dependency rebuild and security verification for evmts/chop: @tevm/voltaire pin, bun audit, build, unit, property, and packaged E2E tests.",
  capabilities: ["sandbox:job"],
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String,
  },
  success: Schema.Struct({
    voltaireAndAudit: CiJob.Result,
    unitPropertyE2e: CiJob.Result,
  }),
  body: (target) =>
    Node.all({
      voltaireAndAudit: voltaireAndAudit.call(target),
      unitPropertyE2e: unitPropertyE2e.call(target),
    }),
})
