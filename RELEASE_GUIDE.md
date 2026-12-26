# Release Guide

Chop builds an npm-compatible archive named `tevm-chop-<version>.tgz`. The archive contains `chop`, `chop-mcp`, TypeScript declarations, and the bundled compiler and CLI parser with their patched runtime dependencies.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run test:e2e
bun run build
npm pack --ignore-scripts
```

After CI and Security pass on the release commit, tag it with `v<version>`, matching `package.json`. The Release workflow builds the archive, audits a fresh installation at high and critical severity, and attaches it to a GitHub release with generated notes. **Pushing the release tag also triggers automatic public npm publication.** Once the GitHub release succeeds, the dependent publish job verifies the attached archive digest and manifest, then uses npm trusted publishing with provenance for `@tevm/chop`. Stable versions use the `latest` distribution tag. Versions containing a hyphen use `next`. For an archive-only rehearsal, stop after local packing and leave the tag unpushed.

Install a release archive with `npm install -g ./tevm-chop-<version>.tgz`.
