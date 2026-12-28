#!/usr/bin/env node
import { VERSION } from "../src/cli/version.js"

// An exact version query needs only package metadata. Let the parser handle
// combinations such as --version --help, where help takes precedence.
if (process.argv.length === 3 && process.argv[2] === "--version") {
	process.stdout.write(`${VERSION}\n\n`)
} else {
	const [{ NodeContext, NodeRuntime }, { Effect }, { cli }] = await Promise.all([
		import("@effect/platform-node"),
		import("effect"),
		import("../src/cli/index.js"),
	])
	cli(process.argv).pipe(Effect.provide(NodeContext.layer), NodeRuntime.runMain)
}
