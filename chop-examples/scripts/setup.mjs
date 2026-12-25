// Builds chop at one pinned commit, packs it, and installs the archive with the locked dependency tree.
// chop is not on npm yet, so this follows the "build one from a checkout" steps in its README.
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const REPOSITORY = "https://github.com/evmts/chop.git"
const COMMIT = "ea9360ce1f285c2147d48a23c9946cb9db4c3025"

const root = fileURLToPath(new URL("..", import.meta.url))
const source = join(root, ".chop-src")
const vendor = join(root, "vendor")

const run = (cwd, command, ...args) => {
	console.log(`$ ${command} ${args.join(" ")}`)
	try {
		execFileSync(command, args, { cwd, stdio: "inherit" })
	} catch (error) {
		console.error(
			error.code === "ENOENT"
				? `setup needs ${command} on PATH (git, Bun 1.2 or later, and npm)`
				: `setup stopped at: ${command} ${args.join(" ")}`,
		)
		process.exit(1)
	}
}

mkdirSync(source, { recursive: true })
mkdirSync(vendor, { recursive: true })
if (!existsSync(join(source, ".git"))) run(source, "git", "init", "--quiet")
run(source, "git", "fetch", "--quiet", "--depth", "1", REPOSITORY, COMMIT)
run(source, "git", "checkout", "--quiet", "--detach", COMMIT)
run(source, "bun", "install", "--frozen-lockfile", "--ignore-scripts")
run(source, "bun", "run", "build")
run(source, "npm", "pack", "--ignore-scripts", "--silent", "--pack-destination", vendor)
run(root, "npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund")
