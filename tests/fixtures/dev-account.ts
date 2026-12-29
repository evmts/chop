import type { TestAccount } from "../../src/node/accounts.js"

/** Fail fixture setup at the lookup, without including account contents in the error. */
export const devAccount = (node: { readonly accounts: readonly TestAccount[] }, index: number): TestAccount => {
	const account = node.accounts[index]
	if (account === undefined) {
		throw new Error(`Missing development account at index ${index} (count ${node.accounts.length})`)
	}
	return account
}
