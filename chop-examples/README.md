# chop-examples

Runnable examples for [chop](https://github.com/evmts/chop). They use the packaged `chop` command the way a project would, and after setup they need no network, node or keys.

| Example | Question it answers |
|---|---|
| [create2-release-gate](./create2-release-gate) | Will this release still deploy to the addresses we published, on every chain we target? |

## Setup

You need Node.js 22 or later, git, [Bun](https://bun.sh), and about 1 GB of free disk space. The smoke check starts chop more than a hundred times, so allow it up to three minutes.

```bash
npm run setup
npm run smoke
```

chop is not on npm yet. `npm run setup` fetches it at one commit (`COMMIT` in [scripts/setup.mjs](./scripts/setup.mjs)), builds and packs it as its README describes, and installs the archive. chop's own build dependencies are pinned by its `bun.lock`, and everything installed here is pinned by `package-lock.json`. npm prints peer dependency warnings from chop's own dependencies during setup.

Tested with chop 0.1.0 at `ea9360ce1f285c2147d48a23c9946cb9db4c3025`, its bundled solc 0.8.39, Node.js 22.24, npm 10.9 and Bun 1.4.5 on Linux.

## Moving to a newer chop

1. Change `COMMIT` in `scripts/setup.mjs` and run `npm run setup`. If chop's version changed, `npm ci` at the end of setup fails or reinstalls the old archive. The next step fixes both.
2. Run `npm install --ignore-scripts ./vendor/<archive>` with the archive that setup just built. This refreshes the lockfile. `npm ci` alone does not notice that a rebuilt archive has new dependencies.
3. In `package-lock.json`, delete the `integrity` line of `node_modules/@tevm/chop`. The archive is built locally, so its hash can differ between machines.
4. Run `npm run smoke`. A new solc version changes every address, so expect the gate to report it.
