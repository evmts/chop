import type { TestAccount } from "../../src/node/accounts.js"

/** Fail fixture setup at the lookup, without including account contents in the error. */
export const devAccount = (node: { readonly accounts: readonly TestAccount[] }, index: number): TestAccount => {
	const account = node.accounts[index]
	if (account === undefined) {
		throw new Error(`Missing development account at index ${index} (count ${node.accounts.length})`)
	}
	return account
}

/** Read an RPC fixture without treating an error, empty list or malformed address as a sender. */
export const firstRpcAccount = (result: unknown): string => {
	if (!Array.isArray(result)) throw new Error("Expected an eth_accounts array")
	const address: unknown = result[0]
	if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
		throw new Error("Expected an Ethereum address at eth_accounts[0]")
	}
	return address
}
