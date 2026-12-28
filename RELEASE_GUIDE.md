# Release Guide

Chop builds an npm-compatible archive named `tevm-chop-<version>.tgz`. The archive contains `chop`, `chop-mcp`, TypeScript declarations, and the bundled compiler and CLI parser with their patched runtime dependencies.

## Prepare

1. Set `version` in `package.json`, and the version in `tests/golden/cli-help.txt` and the README install command.
2. Add a `## [<version>] - <date>` section to `CHANGELOG.md`. The Release workflow copies it into the release notes and stops if it is missing.
3. Check the archive:

```bash
bun install --frozen-lockfile --ignore-scripts
bun run test:e2e
bun run build
npm pack --ignore-scripts
```

## Release

After CI and Security pass on the release commit, tag it with `v<version>`:

```bash
git tag v<version> <commit>
git push origin v<version>
```

The Release workflow builds the archive, audits a fresh installation at high and critical severity, and attaches the archive to a GitHub release. It then publishes the same archive to npm with trusted publishing. Prerelease versions such as `0.3.0-rc.1` use the `next` tag.

Install a release archive with `npm install -g ./tevm-chop-<version>.tgz`.

## First npm publication

npm accepts trusted publishing only for a package that already exists. Until `@tevm/chop` is on npm, the workflow creates the GitHub release, warns and skips npm.

An owner of the `@tevm` scope does this once:

```bash
gh release download v<version> -R evmts/chop -p '*.tgz'
npm publish ./tevm-chop-<version>.tgz --access public --ignore-scripts
```

Then add a trusted publisher in the npm settings for `@tevm/chop`: repository `evmts/chop`, workflow `release.yml`. Later tags publish without a token.
