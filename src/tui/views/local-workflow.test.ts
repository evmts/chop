import { Effect, Ref } from "effect"
import { expect, it, vi } from "vitest"
import { TevmNode, TevmNodeService } from "../../node/index.js"
import { formatStatus } from "../components/StatusBar.js"
import { keyToAction } from "../state.js"
import { deployLocal } from "./Compiler.js"
import { fundEth, getAccountDetails, impersonateAccount } from "./accounts-data.js"
import { mineBlock } from "./blocks-data.js"
import { getCallHistory } from "./call-history-data.js"
import { getContractsData } from "./contracts-data.js"
import { getDashboardData } from "./dashboard-data.js"
import { getSettingsData, setBlockGasLimit } from "./settings-data.js"
import { getTransactionsData } from "./transactions-data.js"

it("intercepts all view inputs while help is visible", () => {
	for (const key of ["m", "i", "f", "j", "k", "d", "down", "1", "return"])
		expect(keyToAction(key, false, true)).toBeNull()
	for (const key of ["?", "escape"]) expect(keyToAction(key, false, true)).toEqual({ _tag: "ToggleHelp" })
	expect(keyToAction("down")).toEqual({ _tag: "ViewKey", key: "j" })
})

it("funds exactly and reconciles impersonation in the local accounts view", async () => {
	const node = await Effect.runPromise(Effect.provide(TevmNodeService, TevmNode.LocalTest()))
	const details = async () => (await Effect.runPromise(getAccountDetails(node))).accounts[0]!
	const { balance, address } = await details()
	for (const raw of ["0.000000000000000001", "1.000000000000000001", "100000000000000000"]) {
		await Effect.runPromise(fundEth(node, address, raw))
	}
	for (const raw of ["1.2.3", "0.0000000000000000001"])
		await expect(Effect.runPromise(fundEth(node, address, raw))).rejects.toThrow()
	expect((await details()).balance).toBe(balance + 10n ** 35n + 10n ** 18n + 2n)
	for (const enabled of [true, false]) {
		await Effect.runPromise(impersonateAccount(node, address, enabled))
		expect(node.impersonationManager.isImpersonated(address)).toBe(enabled)
		expect((await details()).impersonated).toBe(enabled)
	}
	const start = vi.spyOn(node.impersonationManager, "impersonate").mockReturnValueOnce(Effect.die("unavailable"))
	try {
		await expect(Effect.runPromise(impersonateAccount(node, address))).rejects.toThrow()
		expect((await details()).impersonated).toBe(false)
	} finally {
		start.mockRestore()
	}
})

it("shows a confirmed compiler deployment in all local inspection views", async () => {
	const node = await Effect.runPromise(Effect.provide(TevmNodeService, TevmNode.LocalTest()))
	const status = async () => formatStatus(await Effect.runPromise(getDashboardData(node)))
	expect(await status()).toMatch(/31337.*#0.*1 gwei.*10 accounts/)
	const hash = await deployLocal(node, { bytecode: "0x60016000f3", name: "Stop", deployedBytecode: "0x00", abi: [] })
	const receipt = await Effect.runPromise(node.txPool.getReceipt(hash))
	expect((await Effect.runPromise(getTransactionsData(node))).transactions[0]?.hash).toBe(hash)
	expect((await Effect.runPromise(getCallHistory(node)))[0]?.txHash).toBe(hash)
	expect((await Effect.runPromise(getContractsData(node))).contracts[0]?.address).toBe(receipt.contractAddress)
	await Effect.runPromise(Ref.set(node.nodeConfig.chainId, 999n))
	expect(await status()).toMatch(/999.*#1/)
	expect((await Effect.runPromise(getSettingsData(node))).chainId).toBe(999n)
	await Effect.runPromise(setBlockGasLimit(node, 1000000n))
	await Effect.runPromise(Ref.set(node.nodeConfig.nextBlockBaseFeePerGas, 3000000000n))
	const [block] = await Effect.runPromise(mineBlock(node))
	expect(block).toMatchObject({ gasLimit: 1000000n, baseFeePerGas: 3000000000n })
	expect(await status()).toMatch(/999.*#2.*3 gwei/)
})
