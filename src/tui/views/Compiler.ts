import { readFileSync, readdirSync } from "node:fs"
import type { CliRenderer } from "@opentui/core"
import { Effect } from "effect"
import { type CompiledContract, compileSolidity } from "../../compiler/compile.js"
import { checkDeployable, deployContract, localRpcUrl } from "../../compiler/deploy.js"
import { sendTransactionHandler } from "../../handlers/sendTransaction.js"
import type { TevmNodeShape } from "../../node/index.js"
import { getOpenTui } from "../opentui.js"
import { DRACULA } from "../theme.js"

export function createCompiler(renderer: CliRenderer, rpcUrl?: string, node?: TevmNodeShape) {
	const { BoxRenderable, ScrollBoxRenderable, TextRenderable } = getOpenTui()
	const container = new BoxRenderable(renderer, { flexGrow: 1, flexDirection: "column", padding: 1 })
	const title = new TextRenderable(renderer, { content: "Solidity Compiler", fg: DRACULA.cyan })
	const selection = new TextRenderable(renderer, { content: "", fg: DRACULA.foreground })
	const status = new TextRenderable(renderer, { content: "", fg: DRACULA.comment })
	const output = new ScrollBoxRenderable(renderer, { flexGrow: 1 })
	const detail = new TextRenderable(renderer, { content: "", wrapMode: "char" })
	output.add(detail)
	container.add(title)
	container.add(selection)
	container.add(status)
	container.add(output)

	let files: string[] = []
	let fileIndex = 0
	let contractIndex = 0
	let artifacts: readonly CompiledContract[] = []
	let diagnostics = ""
	let busy = false
	let feedback = ""
	let confirming = false
	let deploymentUrl: URL | undefined

	const render = () => {
		const artifact = artifacts[contractIndex]
		selection.content =
			files[fileIndex] === undefined
				? node && !rpcUrl
					? "No .sol or .hex files in the current directory"
					: "No .sol files in the current directory"
				: `File: ${files[fileIndex]} (${fileIndex + 1}/${files.length})`
		status.content = confirming
			? `Submit ${artifact?.name} to ${deploymentUrl?.origin ?? "this local devnet"}? [Enter] Confirm  [Esc] Cancel`
			: feedback || "[j/k] Select file  [Enter] Compile  [h/l] Select contract  [s/m] Scroll  [r] Refresh"
		detail.content = artifact
			? `${artifact.name} (${contractIndex + 1}/${artifacts.length})${rpcUrl || node ? "  [d] Deploy" : ""}\n\n${diagnostics}\n\nABI\n${JSON.stringify(artifact.abi, null, 2)}\n\nBytecode\n${artifact.bytecode}`
			: diagnostics
		renderer.requestRender()
	}

	const clear = () => {
		artifacts = []
		contractIndex = 0
		diagnostics = ""
		feedback = ""
	}

	const refresh = () => {
		if (busy || confirming) return
		const previous = files[fileIndex]
		try {
			files = readdirSync(".", { withFileTypes: true })
				.filter(
					(entry) =>
						entry.isFile() && (entry.name.endsWith(".sol") || (node && !rpcUrl && entry.name.endsWith(".hex"))),
				)
				.map((entry) => entry.name)
				.sort()
			fileIndex = previous === undefined ? 0 : Math.max(0, files.indexOf(previous))
			if (previous !== files[fileIndex]) clear()
		} catch {
			files = []
			clear()
			feedback = "Unable to list Solidity files"
		}
		render()
	}

	const run = async (message: string, action: () => Promise<void>) => {
		busy = true
		feedback = message
		render()
		try {
			await action()
		} catch (error) {
			feedback = error instanceof Error ? error.message : String(error)
		} finally {
			busy = false
			render()
		}
	}

	const confirmDeployment = (key: string) => {
		if (key === "escape") {
			confirming = false
			render()
			return
		}

		const contract = artifacts[contractIndex]
		const url = deploymentUrl
		if (key === "return" && contract && (url || node)) {
			confirming = false
			void run("Submitting deployment...", async () => {
				const hash = url ? await deployContract(url, contract) : await deployLocal(node!, contract)
				feedback = `Deployment submitted: ${hash}`
			})
		}
	}

	const compileFile = (path: string) => {
		clear()
		void run(`Compiling ${path}...`, async () => {
			if (path.endsWith(".hex")) {
				const bytecode = readFileSync(path, "utf8").trim()
				const artifact = { name: path, bytecode, deployedBytecode: "0x", abi: [] }
				checkDeployable(artifact)
				artifacts = [artifact]
				feedback = "Loaded creation bytecode for this local devnet"
				return
			}
			const result = await compileSolidity({ path }, { optimize: false, runs: 200 })
			diagnostics = result.diagnostics.map(({ formattedMessage }) => formattedMessage).join("\n")
			if (!result.diagnostics.some(({ severity }) => severity === "error")) artifacts = result.contracts
			feedback =
				artifacts.length > 0
					? `Compiled ${artifacts.length} contract(s) with solc ${result.version}`
					: "No contracts emitted"
		})
	}

	const handleKey = (key: string) => {
		if (busy) return
		if (confirming) return confirmDeployment(key)

		const path = files[fileIndex]
		switch (key) {
			case "r":
				refresh()
				return
			case "j":
			case "k": {
				const next = Math.max(0, Math.min(files.length - 1, fileIndex + (key === "j" ? 1 : -1)))
				if (next !== fileIndex) clear()
				fileIndex = next
				break
			}
			case "h":
			case "l":
				contractIndex = Math.max(0, Math.min(artifacts.length - 1, contractIndex + (key === "l" ? 1 : -1)))
				break
			case "m":
			case "s":
				output.scrollBy(key === "m" ? 5 : -5)
				return
			case "return":
				if (path) compileFile(path)
				return
			case "d":
				if (artifacts[contractIndex] && (rpcUrl || node)) {
					try {
						deploymentUrl = rpcUrl ? localRpcUrl(rpcUrl) : undefined
						confirming = true
					} catch (error) {
						feedback = error instanceof Error ? error.message : String(error)
					}
				}
				break
		}
		render()
	}

	return { container, handleKey, refresh, isConfirming: () => confirming }
}

export async function deployLocal(node: TevmNodeShape, contract: CompiledContract): Promise<string> {
	checkDeployable(contract)
	const from = node.accounts[0]?.address
	if (!from) throw new Error("Local deployment requires a funded account")
	const { hash } = await Effect.runPromise(sendTransactionHandler(node)({ from, data: contract.bytecode }))
	const receipt = await Effect.runPromise(Effect.option(node.txPool.getReceipt(hash)))
	if (receipt._tag === "Some" && !receipt.value.status) throw new Error(`Deployment failed in the local EVM (${hash})`)
	return hash
}
