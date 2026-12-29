# Chop debugger UI

The [Solid application](solid/App.tsx) displays the stack, memory, storage,
gas usage and execution steps for the Zig debugger.

## Check a change

From the repository root, use Node.js 26.15.1 and npm with registry access.
These are the steps in the [browser job](../.github/workflows/verify.yml).

```sh
cd ui
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run test:coverage -- --run --maxWorkers=2
npm run build
```

- `check` runs TypeScript and Biome without rewriting files. Use this for
  review. The separate `lint` command applies fixes, including unsafe ones.
- Vitest runs the UI against a simulated window and WebUI bridge. See the
  [test setup](test/setup.ts) and [coverage thresholds](vitest.config.ts).
  The HTML coverage report is in `coverage/index.html`.
- Vite writes `dist/`. The [bundle check](../bench/frontend.mjs) then
  measures raw bytes, compressed bytes and JavaScript parse time. If the
  build fails after reporting sizes, compare the totals with the limits
  and inspect the largest assets.

For a focused run from this directory, use the command below.

```sh
npm test -- --run solid/App.integration.test.tsx
```

It exercises the actual panel controls and supplies EVM responses through
the window bindings. A passing browser job does not exercise native EVM
execution or release packaging.

## Try the interface

Run `npm run dev` from this directory and open the URL printed by Vite.
[Vite](vite.config.ts) uses port 1420 and stops if the port is busy.
The development server provides the frontend. Loading, stepping and
resetting bytecode require the native host.

| Key   | Action                                                        |
| ----- | ------------------------------------------------------------- |
| Space | Run or pause. A focused button keeps its normal Space action. |
| S     | Step while paused.                                            |
| R     | Reset execution.                                              |

The debugger leaves these keys available in text fields, editable content
and select menus. Use the panel controls to inspect a specific view.
The status badge shows whether the EVM is running or paused.

## Trace a native call

1. [The Zig host](app.zig) binds the bytecode, step, reset and state handlers.
2. [The bridge declarations](solid/vite-env.d.ts) describe the functions
   on `window`. The app supplies `on_web_ui_ready` and the keyboard command
   callbacks. They are absent before initialization and removed on cleanup.
3. [The frontend helpers](solid/lib/utils.ts) interpret native responses.
   [The debugger](solid/components/evm-debugger/EvmDebugger.tsx) passes the
   resulting state to its panels.

The [native build helper](build.zig) still refers to the earlier
`apps/devtool` layout. The standalone frontend lives here in `ui/`.
