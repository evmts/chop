import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const promptCheck = CiJob.make("gardening-prompt", {
  steps: [
    {
      name: "verify-prompt",
      run: "test -s .smithers/prompts/gardening.md && head -n 5 .smithers/prompts/gardening.md",
      timeoutSeconds: 60,
    },
    {
      name: "verify-manifest",
      run: "node -e 'const fs = require(\"node:fs\"); const m = JSON.parse(fs.readFileSync(\".smithers/factory.json\", \"utf8\")); if (m.apiVersion !== 1 || !Array.isArray(m.contributes?.triggers)) process.exit(1); console.log(\"triggers:\", m.contributes.triggers.length)'",
      timeoutSeconds: 60,
    },
  ],
})

const lintTypecheckAudit = CiJob.make("lint-typecheck-audit", {
  steps: [
    {
      name: "install-deps",
      run: "bun install --frozen-lockfile --ignore-scripts",
      timeoutSeconds: 240,
    },
    {
      name: "security-audit",
      run: "bun audit --audit-level=high",
      timeoutSeconds: 120,
    },
    {
      name: "lint-and-typecheck",
      run: "bun run lint && bun run typecheck",
      timeoutSeconds: 180,
    },
  ],
})

const testsAndProperties = CiJob.make("tests-and-properties", {
  needs: ["lint-typecheck-audit"],
  steps: [
    {
      name: "install-deps",
      run: "bun install --frozen-lockfile --ignore-scripts",
      timeoutSeconds: 240,
    },
    {
      name: "unit-and-property-tests",
      run: "bun run test && bun run test:property",
      timeoutSeconds: 300,
    },
  ],
})

export default Flow.make("gardening", {
  description:
    "Daily repository gardening for evmts/chop: prompt hygiene, bun audit, Biome lint, TypeScript typecheck, unit tests, and fast-check property tests.",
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
    promptCheck: CiJob.Result,
    lintTypecheckAudit: CiJob.Result,
    testsAndProperties: CiJob.Result,
  }),
  body: (target) =>
    Node.all({
      promptCheck: promptCheck.call(target),
      lintTypecheckAudit: lintTypecheckAudit.call(target),
      testsAndProperties: testsAndProperties.call(target),
    }),
})
